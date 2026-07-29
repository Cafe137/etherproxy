import { Cache, Dates, Numbers, Types } from 'cafe-utility'
import { IncomingMessage, Server, ServerResponse, createServer } from 'http'

export interface MetricsSnapshot {
    timestamp: string
    uptimeSeconds: number
    activeRequests: number
    cacheSize: number
    responses: Record<number, number>
    requests: Record<string, { hits: number; misses: number; failures: number }>
}

export interface ProxyConfig {
    target: string
    ttl: number
    timeout: number
    maxBodySize?: number
    onError?: (err: NodeJS.ErrnoException) => void
    metricsInterval?: number
    onMetrics?: (snapshot: MetricsSnapshot) => void
    telegramToken?: string
    telegramChatId?: string
    telegramName?: string
    verbose?: boolean
}

export interface ProxyHandle {
    server: Server
    setTarget: (url: string) => void
}

export function createProxy(config: ProxyConfig): ProxyHandle {
    const {
        ttl,
        timeout,
        maxBodySize = 1 * 1024 * 1024,
        onError,
        metricsInterval = 15 * 60 * 1000,
        onMetrics,
        telegramToken,
        telegramChatId,
        telegramName,
        verbose
    } = config

    let target = config.target

    const startedAt = Date.now()
    let activeRequests = 0
    const responseMetrics = new Map<number, number>()
    const methodMetrics = new Map<string, { hits: number; misses: number; failures: number }>()

    function getMethodEntry(method: string) {
        let entry = methodMetrics.get(method)
        if (!entry) {
            entry = { hits: 0, misses: 0, failures: 0 }
            methodMetrics.set(method, entry)
        }
        return entry
    }

    function trackResponse(statusCode: number) {
        responseMetrics.set(statusCode, (responseMetrics.get(statusCode) ?? 0) + 1)
    }

    let lastErrorReport = 0
    const sequence = Numbers.createSequence()

    const cleanupTimer = setInterval(() => {
        Cache.deleteExpired()
    }, Dates.seconds(ttl))

    const metricsTimer = onMetrics
        ? setInterval(() => {
              const responses: MetricsSnapshot['responses'] = {}
              for (const [code, count] of responseMetrics) {
                  responses[code] = count
              }
              const requests: MetricsSnapshot['requests'] = {}
              for (const [method, counts] of methodMetrics) {
                  requests[method] = { ...counts }
              }
              onMetrics({
                  timestamp: new Date().toISOString(),
                  uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
                  activeRequests,
                  cacheSize: Cache.size(),
                  responses,
                  requests
              })
          }, metricsInterval)
        : null

    function formatError(error: unknown): string {
        if (!(error instanceof Error)) {
            return String(error)
        }
        const cause = (error as NodeJS.ErrnoException & { cause?: unknown }).cause
        if (cause) {
            const causeMessage = cause instanceof Error ? cause.message : String(cause)
            return `${error.message} (caused by: ${causeMessage})`
        }
        return error.message
    }

    async function sendTelegramAlert(text: string) {
        if (!telegramToken || !telegramChatId) {
            return
        }
        await fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: telegramChatId, text }),
            signal: AbortSignal.timeout(Dates.seconds(timeout))
        }).catch(error => {
            console.error('Failed to send Telegram alert:', error)
        })
    }

    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
        activeRequests++
        response.on('finish', () => {
            activeRequests--
        })
        request.on('error', error => {
            console.error(error)
        })
        response.on('error', error => {
            console.error(error)
        })
        const chunks: Buffer[] = []
        let bodySize = 0
        let limitExceeded = false
        request.on('data', (chunk: Buffer) => {
            bodySize += chunk.byteLength
            if (bodySize > maxBodySize) {
                if (!limitExceeded) {
                    limitExceeded = true
                    response.statusCode = 413
                    response.setHeader('Content-Type', 'text/plain')
                    trackResponse(413)
                    response.end('413 Payload Too Large', () => request.socket.destroy())
                }
                return
            }
            chunks.push(chunk)
        })
        request.on('end', async () => {
            if (response.writableEnded) {
                return
            }
            let body: Record<string, unknown>
            try {
                body = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
            } catch {
                response.statusCode = 400
                response.setHeader('Content-Type', 'text/plain')
                trackResponse(400)
                response.end('400 Bad Request')
                return
            }
            if (!Types.isStrictlyObject(body)) {
                response.statusCode = 400
                response.setHeader('Content-Type', 'text/plain')
                trackResponse(400)
                response.end('400 Bad Request')
                return
            }
            try {
                const method = String(body.method ?? 'unknown')
                const id = body.id
                delete body.id
                const key = JSON.stringify(body)
                body.id = sequence.next()
                if (verbose) {
                    console.log('>', body)
                }
                let cacheHit = true
                const json = await Cache.getDeferred<Record<string, unknown>>(
                    key,
                    Dates.seconds(ttl),
                    () => {
                        const init = {
                            method: 'POST',
                            signal: AbortSignal.timeout(Dates.seconds(timeout)),
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(body)
                        }
                        return fetch(target, init).then(async x => {
                            const text = await x.text()
                            try {
                                return Types.asObject(JSON.parse(text))
                            } catch {
                                throw new Error(`Upstream HTTP ${x.status}: ${text.slice(0, 300)}`)
                            }
                        })
                    },
                    {
                        onMiss: () => {
                            cacheHit = false
                            getMethodEntry(method).misses++
                        },
                        onFailure: () => {
                            getMethodEntry(method).failures++
                        }
                    }
                )
                if (cacheHit) {
                    getMethodEntry(method).hits++
                }
                if (verbose) {
                    console.log('<', json)
                }
                response.setHeader('Content-Type', 'application/json')
                trackResponse(200)
                response.end(JSON.stringify({ ...json, id }))
            } catch (error) {
                console.error(error)
                response.statusCode = 503
                response.setHeader('Content-Type', 'text/plain')
                trackResponse(503)
                response.end('503 Service Unavailable')
                if (lastErrorReport + Dates.seconds(30) < Date.now()) {
                    lastErrorReport = Date.now()
                    const method = String(body?.method ?? 'unknown')
                    sendTelegramAlert(
                        `${telegramName ? `[${telegramName}] ` : ''}Etherproxy encountered an error calling ${method} on ${target}: ${formatError(error)}`
                    )
                }
            }
        })
    })

    if (onError) {
        server.on('error', onError)
    }

    server.on('close', () => {
        clearInterval(cleanupTimer)
        if (metricsTimer) {
            clearInterval(metricsTimer)
        }
    })

    return {
        server,
        setTarget: (url: string) => {
            target = url
        }
    }
}
