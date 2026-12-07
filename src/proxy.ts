import { Readable } from 'node:stream'

import type { HttpBindings } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

import { AccessError, resolveApiKey } from './access.js'
import { isFirebaseConfigured, isFirebaseInitialized } from './auth.js'
import { getCacheSnapshot, getSpeech } from './cache.js'
import { config } from './config.js'
import {
	GEMINI_TTS_MODELS,
	GEMINI_TTS_VOICES,
	type Model,
	type Voice,
} from './core.js'
import { normalizeGeminiError } from './gemini-error.js'
import { logger } from './logger.js'
import { getStatsSnapshot } from './stats.js'

const app = new Hono<{ Bindings: HttpBindings }>()

const rateLimits = new Map<string, number[]>()

const RATE_LIMIT_MAX = 10
const RATE_LIMIT_WINDOW = 60_000

function getRequestIp(c: Parameters<typeof getConnInfo>[0]): string {
	const cloudflareIp = c.req.header('CF-Connecting-IP')
	if (cloudflareIp) return cloudflareIp.trim()

	const forwardedFor = c.req.header('X-Forwarded-For')
	if (forwardedFor) {
		const ip = forwardedFor.split(',')[0]?.trim()
		if (ip) return ip
	}

	const realIp = c.req.header('X-Real-IP')
	if (realIp) return realIp.trim()

	return getConnInfo(c).remote.address ?? 'unknown'
}

function checkRateLimit(ip: string): {
	allowed: boolean
	requestCount: number
	requestsRemaining: number
} {
	const now = Date.now()
	const timestamps = rateLimits.get(ip) ?? []

	const recentTimestamps = timestamps.filter(
		(timestamp) => now - timestamp < RATE_LIMIT_WINDOW,
	)

	const requestCount = recentTimestamps.length + 1
	const requestsRemaining = Math.max(0, RATE_LIMIT_MAX - requestCount)

	if (recentTimestamps.length >= RATE_LIMIT_MAX) {
		rateLimits.set(ip, recentTimestamps)

		return {
			allowed: false,
			requestCount,
			requestsRemaining: 0,
		}
	}

	recentTimestamps.push(now)
	rateLimits.set(ip, recentTimestamps)

	return {
		allowed: true,
		requestCount,
		requestsRemaining,
	}
}

app.use(
	'*',
	cors({
		origin: function (origin) {
			if (config.corsOrigins.includes('*')) {
				return '*'
			}

			if (/^https?:\/\/localhost(?::\d+)?$/.test(origin)) {
				return origin
			}

			return config.corsOrigins.includes(origin) ? origin : null
		},
		allowMethods: ['GET', 'POST', 'OPTIONS'],
		allowHeaders: ['Content-Type', 'Authorization', 'x-goog-api-key'],
		maxAge: 86400,
	}),
)

app.get('/health', (c) => {
	return c.json({ status: 'ok' })
})

app.get('/v1/voices', (c) => {
	return c.json({
		voices: GEMINI_TTS_VOICES.map(function (voice) {
			return {
				id: voice,
				name: voice,
			}
		}),
	})
})

app.get('/v1/audio/speech', async (c) => {
	const input = c.req.query('input')
	const model = c.req.query('model')
	const voice = c.req.query('voice')
	const languageCode = c.req.query('languageCode')
	const systemInstruction = c.req.query('systemInstruction')

	if (!input?.trim() || !model?.trim() || !voice?.trim()) {
		return c.json(
			{
				error: 'input, model and voice must be non-empty strings',
			},
			400,
		)
	}

	if (!GEMINI_TTS_MODELS.includes(model as Model)) {
		return c.json(
			{
				error: `Unsupported model. Supported models: ${GEMINI_TTS_MODELS.join(', ')}`,
			},
			400,
		)
	}

	if (!GEMINI_TTS_VOICES.includes(voice as Voice)) {
		return c.json(
			{
				error: `Unsupported voice. Supported voices: ${GEMINI_TTS_VOICES.join(', ')}`,
			},
			400,
		)
	}

	if (languageCode !== undefined) {
		try {
			if (!languageCode.trim()) {
				throw new Error()
			}

			Intl.getCanonicalLocales(languageCode)
		} catch {
			return c.json(
				{
					error:
						'languageCode must be a valid BCP-47 language tag when provided',
				},
				400,
			)
		}
	}

	if (systemInstruction !== undefined && !systemInstruction.trim()) {
		return c.json(
			{ error: 'systemInstruction must be a non-empty string when provided' },
			400,
		)
	}

	let apiKey: string

	try {
		apiKey = await resolveApiKey(
			c.req.header('x-goog-api-key'),
			c.req.header('Authorization'),
		)
	} catch (error) {
		if (error instanceof AccessError) {
			return c.json({ error: error.message }, error.status as 401 | 403)
		}

		throw error
	}

	const ip = getRequestIp(c)
	const limit = checkRateLimit(ip)

	if (!limit.allowed) {
		logger.rateLimit(ip, limit.requestCount)

		return c.json({ error: 'Rate limit exceeded. Try again later.' }, 429)
	}

	logger.request(ip, limit.requestCount, limit.requestsRemaining)

	try {
		const audio = await getSpeech(
			{
				input,
				model: model as Model,
				voice: voice as Voice,
				...(languageCode ? { languageCode } : {}),
				...(systemInstruction ? { systemInstruction } : {}),
			},
			apiKey,
		)

		const stream =
			audio.body instanceof Readable
				? Readable.toWeb(audio.body)
				: Readable.toWeb(Readable.from([audio.body]))

		return new Response(stream as globalThis.ReadableStream<Uint8Array>, {
			headers: {
				'content-type': 'audio/mpeg',
				'content-length': String(audio.size),
				'cache-control': 'private, max-age=31536000, immutable',
			},
		})
	} catch (error) {
		const normalized = normalizeGeminiError(error)

		logger.error('speech', 'Speech synthesis failed', error)

		return c.json(
			{ error: normalized.message },
			normalized.status as ContentfulStatusCode,
			normalized.retryAfter
				? { 'Retry-After': normalized.retryAfter }
				: undefined,
		)
	}
})

app.post('/v1/audio/speech', async (c) => {
	return c.json({ error: 'POST endpoint temporarily disabled' }, 410)
})

app.get('/debug', async (c) => {
	if (!config.debugToken) {
		return c.notFound()
	}

	if (c.req.header('x-debug-token') !== config.debugToken) {
		return c.json({ error: 'Unauthorized' }, 401)
	}

	const now = Date.now()

	const clients = Array.from(rateLimits.entries())
		.map(function ([ip, timestamps]) {
			const recent = timestamps.filter(
				(timestamp) => now - timestamp < RATE_LIMIT_WINDOW,
			)

			return {
				ip,
				requestCount: recent.length,
				remaining: Math.max(0, RATE_LIMIT_MAX - recent.length),
			}
		})
		.filter(function (client) {
			return client.requestCount > 0
		})

	return c.json({
		server: {
			uptime: process.uptime(),
			nodeVersion: process.version,
			memoryUsage: process.memoryUsage(),
		},
		rateLimits: {
			maxRequests: RATE_LIMIT_MAX,
			windowMs: RATE_LIMIT_WINDOW,
			clients,
		},
		cache: getCacheSnapshot(),
		stats: await getStatsSnapshot(),
		firebase: {
			serviceAccountFound: isFirebaseConfigured(),
			adminInitialized: isFirebaseInitialized(),
		},
	})
})

export { app }
