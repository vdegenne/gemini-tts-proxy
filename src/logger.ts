import { config } from './config.js'

type LogLevel = 'info' | 'warn' | 'error'

const colors = {
	reset: '\x1b[0m',
	dim: '\x1b[2m',
	cyan: '\x1b[36m',
	green: '\x1b[32m',
	yellow: '\x1b[33m',
	red: '\x1b[31m',
	magenta: '\x1b[35m',
}

const levelColors: Record<LogLevel, string> = {
	info: colors.green,
	warn: colors.yellow,
	error: colors.red,
}

function write(
	level: LogLevel,
	category: string,
	message: string,
	details?: unknown,
): void {
	const timestamp = new Date().toISOString()
	const color = levelColors[level]

	const prefix =
		`${colors.dim}[${timestamp}]${colors.reset} ` +
		`${color}[${level.toUpperCase()}]${colors.reset} ` +
		`${colors.magenta}[${category}]${colors.reset}`

	const output =
		level === 'error'
			? console.error
			: level === 'warn'
				? console.warn
				: console.log

	if (details === undefined) {
		output(`${prefix} ${message}`)
	} else {
		output(`${prefix} ${message}`, details)
	}
}

export const logger = {
	info(category: string, message: string, details?: unknown): void {
		if (!config.isDevelopment) return
		write('info', category, message, details)
	},

	warn(category: string, message: string, details?: unknown): void {
		if (!config.isDevelopment) return
		write('warn', category, message, details)
	},

	error(category: string, message: string, error?: unknown): void {
		write('error', category, message, error)
	},

	request(ip: string, requestsCount: number, requestsRemaining: number): void {
		if (!config.isDevelopment) return

		write(
			'info',
			'request',
			`${colors.cyan}${ip}${colors.reset} — ${requestsCount} request(s), ${requestsRemaining} remaining`,
		)
	},

	rateLimit(ip: string, requestsCount: number): void {
		write(
			'warn',
			'rate-limit',
			`${colors.cyan}${ip}${colors.reset} exceeded the rate limit (${requestsCount} requests)`,
		)
	},
}
