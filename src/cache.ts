import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { GoogleGenAI } from '@google/genai'

import { config } from './config.js'
import { getAudioPath, getCacheKey, type SpeechOptions } from './core.js'
import { encodePcmToMp3 } from './ffmpeg.js'
import { logger } from './logger.js'
import { recordUsage } from './stats.js'

export interface CachedAudio {
	body: Buffer | Readable
	size: number
}

interface MemoryEntry {
	data: Buffer
}

interface PcmFormat {
	sampleRate: number
	bitsPerSample: number
	channels: number
}

const memoryCache = new Map<string, MemoryEntry>()
const inFlight = new Map<string, Promise<void>>()

let memoryCacheSize = 0

export function getDiskPath(hash: string): string {
	return join(config.cacheDir, getAudioPath(hash))
}

function getMemory(hash: string): Buffer | undefined {
	const entry = memoryCache.get(hash)

	if (!entry) return undefined

	// Refresh insertion order to implement LRU.
	memoryCache.delete(hash)
	memoryCache.set(hash, entry)

	return entry.data
}

function setMemory(hash: string, data: Buffer): void {
	if (data.length > config.memoryCacheMaxBytes) return

	const previous = memoryCache.get(hash)

	if (previous) {
		memoryCacheSize -= previous.data.length
		memoryCache.delete(hash)
	}

	while (memoryCacheSize + data.length > config.memoryCacheMaxBytes) {
		const oldest = memoryCache.keys().next().value as string | undefined

		if (oldest === undefined) break

		const entry = memoryCache.get(oldest)!

		memoryCacheSize -= entry.data.length
		memoryCache.delete(oldest)
	}

	memoryCache.set(hash, { data })
	memoryCacheSize += data.length
}

async function getDiskAudio(hash: string): Promise<CachedAudio | undefined> {
	const path = getDiskPath(hash)

	let fileSize: number

	try {
		fileSize = (await stat(path)).size
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined
		}

		throw error
	}

	if (fileSize <= config.memoryCacheMaxBytes) {
		const data = await readFile(path)
		setMemory(hash, data)

		return { body: data, size: data.length }
	}

	return {
		body: createReadStream(path),
		size: fileSize,
	}
}

async function synthesize(
	options: SpeechOptions,
	hash: string,
	apiKey: string,
): Promise<void> {
	const startedAt = Date.now()
	const path = getDiskPath(hash)
	const directory = join(path, '..')
	const tempPath = `${path}.${randomUUID()}.tmp`

	logger.info('tts', 'Starting synthesis', {
		hash,
		model: options.model,
		voice: options.voice,
		languageCode: options.languageCode ?? null,
		inputLength: options.input.length,
		systemInstruction: options.systemInstruction ?? null,
	})

	if (!apiKey) {
		logger.error('gemini', 'Missing Gemini API key')
		throw new Error('No Gemini API key was provided')
	}

	await mkdir(directory, { recursive: true })

	try {
		const ai = new GoogleGenAI({
			apiKey,
			httpOptions: {
				apiVersion: 'v1beta',
			},
		})

		const chunks: Buffer[] = []
		let pcmFormat: PcmFormat | undefined

		function addPcmChunk(
			data: string,
			mimeType: string,
			sampleRate?: number,
			channels?: number,
		): void {
			const match = mimeType.match(/^audio\/L(\d+)(?:;rate=(\d+))?/i)

			if (!match) {
				throw new Error(`Unsupported Gemini audio format: ${mimeType}`)
			}

			const format: PcmFormat = {
				bitsPerSample: Number(match[1]),
				sampleRate: sampleRate ?? Number(match[2] ?? 24000),
				channels: channels ?? 1,
			}

			if (format.bitsPerSample !== 16) {
				throw new Error(`Unsupported PCM bit depth: ${format.bitsPerSample}`)
			}

			if (pcmFormat) {
				if (
					pcmFormat.sampleRate !== format.sampleRate ||
					pcmFormat.bitsPerSample !== format.bitsPerSample ||
					pcmFormat.channels !== format.channels
				) {
					throw new Error('Gemini returned inconsistent audio formats')
				}
			} else {
				pcmFormat = format

				logger.info('gemini', 'PCM format detected', format)
			}

			const buffer = Buffer.from(data, 'base64')
			chunks.push(buffer)

			logger.info('gemini', 'Audio chunk received', {
				chunkSize: buffer.length,
				totalChunks: chunks.length,
				totalBytes: chunks.reduce(function (total, chunk) {
					return total + chunk.length
				}, 0),
			})
		}

		const languageNames = new Intl.DisplayNames(['en'], {
			type: 'language',
			languageDisplay: 'standard',
		})

		const languageInstruction = options.languageCode
			? `Speak the input text in ${languageNames.of(options.languageCode) ?? options.languageCode}. Preserve the original wording and do not translate it.`
			: null

		const systemInstruction =
			[languageInstruction, options.systemInstruction]
				.filter(Boolean)
				.join('\n\n') || null

		if (options.model.startsWith('gemini-3.8-')) {
			logger.info('gemini', 'Using Interactions API', {
				model: options.model,
				voice: options.voice,
				text: options.input,
				language: options.languageCode ?? null,
				systemInstruction,
			})

			const requestStartedAt = Date.now()

			const response = await ai.interactions.create({
				model: options.model,
				input: [
					{
						type: 'user_input',
						content: [
							{
								type: 'text',
								text: options.input,
								annotations: systemInstruction
									? [
											{
												type: 'speech_metadata',
												style: systemInstruction,
											},
										]
									: undefined,
							},
						],
					},
				],
				response_format: {
					type: 'audio',
					mime_type: 'audio/l16',
					sample_rate: 24000,
				},
				generation_config: {
					speech_config: [
						{
							voice: options.voice,
							...(options.languageCode
								? { language: options.languageCode }
								: {}),
						},
					],
				},
				stream: true,
			})

			logger.info('gemini', 'Interactions API stream opened', {
				elapsedMs: Date.now() - requestStartedAt,
			})

			for await (const event of response) {
				if (event.event_type !== 'step.delta') continue

				const delta = event.delta

				if (delta.type !== 'audio' || !delta.data) continue

				addPcmChunk(
					delta.data,
					delta.mime_type ?? 'audio/l16',
					delta.sample_rate ?? 24000,
					delta.channels ?? 1,
				)
			}

			logger.info('gemini', 'Interactions API stream completed', {
				elapsedMs: Date.now() - requestStartedAt,
				chunks: chunks.length,
			})
		} else {
			logger.info('gemini', 'Using Generate Content API', {
				model: options.model,
				voice: options.voice,
				text: options.input,
				languageCode: options.languageCode ?? null,
				systemInstruction,
			})

			const requestStartedAt = Date.now()

			const response = await ai.models.generateContentStream({
				model: options.model,
				contents: [
					{
						role: 'user',
						parts: [
							{
								text: systemInstruction
									? `${systemInstruction}\n\n${options.input}`
									: options.input,
							},
						],
					},
				],
				config: {
					responseModalities: ['AUDIO'],
					speechConfig: {
						...(options.languageCode
							? { languageCode: options.languageCode }
							: {}),
						voiceConfig: {
							voice: options.voice,
						},
					},
				},
			})

			logger.info('gemini', 'Generate Content API stream opened', {
				elapsedMs: Date.now() - requestStartedAt,
			})

			for await (const chunk of response) {
				const parts = chunk.candidates?.[0]?.content?.parts ?? []

				for (const part of parts) {
					const inlineData = part.inlineData

					if (!inlineData?.data) continue

					addPcmChunk(inlineData.data, inlineData.mimeType ?? '')
				}
			}

			logger.info('gemini', 'Generate Content API stream completed', {
				elapsedMs: Date.now() - requestStartedAt,
				chunks: chunks.length,
			})
		}

		if (chunks.length === 0 || !pcmFormat) {
			logger.error('gemini', 'No audio returned by Gemini', {
				hash,
				model: options.model,
				languageCode: options.languageCode ?? null,
				chunks: chunks.length,
			})

			throw new Error('Gemini returned no audio data')
		}

		const pcmBuffer = Buffer.concat(chunks)

		logger.info('gemini', 'Audio generation completed', {
			hash,
			chunks: chunks.length,
			pcmSize: pcmBuffer.length,
			pcmFormat,
		})

		const conversionStartedAt = Date.now()

		await encodePcmToMp3(pcmBuffer, tempPath, pcmFormat)

		logger.info('audio', 'MP3 conversion completed', {
			elapsedMs: Date.now() - conversionStartedAt,
		})

		await rename(tempPath, path)

		const fileSize = (await stat(path)).size

		logger.info('cache', 'Audio written to disk', {
			hash,
			fileSize,
		})

		if (fileSize <= config.memoryCacheMaxBytes) {
			try {
				setMemory(hash, await readFile(path))

				logger.info('cache', 'Audio loaded into memory cache', {
					hash,
					fileSize,
				})
			} catch (error) {
				logger.warn('cache', 'Could not load audio into memory cache', error)
				// The disk cache remains usable if memory caching fails.
			}
		}

		logger.info('tts', 'Synthesis completed', {
			hash,
			totalElapsedMs: Date.now() - startedAt,
			fileSize,
		})
	} catch (error) {
		logger.error('tts', 'Synthesis failed', {
			hash,
			model: options.model,
			voice: options.voice,
			languageCode: options.languageCode ?? null,
			error,
		})

		throw error
	} finally {
		await unlink(tempPath).catch(() => {})
	}
}

export async function getSpeech(
	options: SpeechOptions,
	apiKey: string,
): Promise<CachedAudio> {
	const startedAt = Date.now()

	logger.info('tts', 'Speech request received', {
		model: options.model,
		voice: options.voice,
		languageCode: options.languageCode ?? null,
		inputLength: options.input.length,
		systemInstruction: options.systemInstruction ?? null,
	})

	const hash = await getCacheKey(options)

	logger.info('cache', 'Cache key generated', { hash })

	let audio = getMemory(hash)

	if (audio) {
		logger.info('cache', 'Memory cache HIT', {
			hash,
			size: audio.length,
		})

		recordUsage(hash)

		logger.info('tts', 'Speech request completed from memory cache', {
			hash,
			elapsedMs: Date.now() - startedAt,
		})

		return { body: audio, size: audio.length }
	}

	logger.info('cache', 'Memory cache MISS', { hash })

	const cached = await getDiskAudio(hash)

	if (cached) {
		logger.info('cache', 'Disk cache HIT', {
			hash,
			size: cached.size,
		})

		recordUsage(hash)

		logger.info('tts', 'Speech request completed from disk cache', {
			hash,
			elapsedMs: Date.now() - startedAt,
		})

		return cached
	}

	logger.info('cache', 'Disk cache MISS', { hash })

	let pending = inFlight.get(hash)

	if (pending) {
		logger.info('tts', 'Joining existing in-flight synthesis', { hash })
	} else {
		logger.info('tts', 'Starting new synthesis', { hash })

		pending = synthesize(options, hash, apiKey)
		inFlight.set(hash, pending)

		void pending.then(
			() => {
				if (inFlight.get(hash) === pending) {
					inFlight.delete(hash)
				}
			},
			() => {
				if (inFlight.get(hash) === pending) {
					inFlight.delete(hash)
				}
			},
		)
	}

	await pending

	audio = getMemory(hash)

	if (audio) {
		recordUsage(hash)

		logger.info(
			'tts',
			'Speech request completed from memory cache after synthesis',
			{
				hash,
				size: audio.length,
				elapsedMs: Date.now() - startedAt,
			},
		)

		return { body: audio, size: audio.length }
	}

	const result = await getDiskAudio(hash)

	if (!result) {
		logger.error('cache', 'Generated audio missing from disk cache', { hash })

		throw new Error('Audio was generated but is missing from the disk cache')
	}

	recordUsage(hash)

	logger.info(
		'tts',
		'Speech request completed from disk cache after synthesis',
		{
			hash,
			size: result.size,
			elapsedMs: Date.now() - startedAt,
		},
	)

	return result
}

export function getCacheSnapshot() {
	return {
		memory: {
			entries: memoryCache.size,
			sizeBytes: memoryCacheSize,
			maxSizeBytes: config.memoryCacheMaxBytes,
			inFlight: inFlight.size,
		},
	}
}
