#!/usr/bin/env node
import { readFileSync } from 'node:fs'

import { serve } from '@hono/node-server'

import { config } from './config.js'
import { checkFFmpeg } from './ffmpeg.js'
import { app } from './proxy.js'
import { closeStats } from './stats.js'

let ffmpegInfo: Awaited<ReturnType<typeof checkFFmpeg>>

try {
	ffmpegInfo = await checkFFmpeg()
} catch (error) {
	console.error('\nFFmpeg validation failed.')
	console.error(error instanceof Error ? error.message : error)
	console.error(
		'Please install FFmpeg 4.4 or newer with libmp3lame support and make sure it is available in PATH.',
	)
	process.exit(1)
}

const server = serve({
	fetch: app.fetch,
	hostname: config.host,
	port: config.port,
})

await new Promise<void>(function (resolve, reject) {
	server.once('listening', resolve)
	server.once('error', reject)
})

const serviceAccountFound = (await import('./auth.js')).isFirebaseConfigured()
const apiKeyLoaded = Boolean(config.apiKey)

const { version } = JSON.parse(
	readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string }

const c = {
	reset: '\x1B[0m',
	bold: '\x1B[1m',
	dim: '\x1B[2m',
	green: '\x1B[32m',
	red: '\x1B[31m',
	cyan: '\x1B[36m',
	yellow: '\x1B[33m',
}

function status(loaded: boolean, success = 'Loaded', failure = 'Missing') {
	return loaded
		? `${c.green}● ${success}${c.reset}`
		: `${c.red}● ${failure}${c.reset}`
}

const corsOrigins = config.corsOrigins

console.log(`
${c.cyan}${c.bold}╭──────────────────────────────────────────────╮
│              GEMINI TTS PROXY                │
╰──────────────────────────────────────────────╯${c.reset}

  ${c.dim}SERVER${c.reset}
  ${c.bold}Version${c.reset}          ${version}
  ${c.bold}Environment${c.reset}      ${config.nodeEnv}
  ${c.bold}Address${c.reset}          http://${config.host}:${config.port}

  ${c.dim}SERVICES${c.reset}
  ${c.bold}Gemini API key${c.reset}   ${status(apiKeyLoaded)}
  ${c.bold}Service account${c.reset}  ${status(serviceAccountFound, 'File found')}
  ${c.bold}Firebase Admin${c.reset}   ${c.yellow}Lazy initialization${c.reset}
  ${c.bold}FFmpeg${c.reset}           ${ffmpegInfo.version}

  ${c.dim}STORAGE${c.reset}
  ${c.bold}Cache directory${c.reset}  ${config.cacheDir}

  ${c.dim}CORS ORIGINS (${corsOrigins.length + 1})${c.reset}
  ${c.green}●${c.reset} http://localhost:*
${
	corsOrigins.length
		? corsOrigins
				.map((origin) => `  ${c.green}●${c.reset} ${origin}`)
				.join('\n')
		: `  ${c.red}● No additional origins configured${c.reset}`
}

${c.dim}────────────────────────────────────────────────${c.reset}
`)

let shuttingDown = false

async function shutdown(signal: NodeJS.Signals): Promise<void> {
	if (shuttingDown) return
	shuttingDown = true

	console.log(`\nReceived ${signal}. Shutting down Gemini TTS Proxy...`)

	server.close()

	try {
		await closeStats()
		console.log('Usage stats flushed successfully.')
	} catch (error) {
		console.error('Failed to flush usage stats:', error)
		process.exitCode = 1
	}

	console.log('Gemini TTS Proxy stopped.')
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
