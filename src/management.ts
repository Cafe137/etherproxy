import { IncomingMessage, Server, ServerResponse, createServer } from 'http'

export function createManagementServer(setTarget: (url: string) => void): Server {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'PUT' && req.url === '/target') {
            const chunks: Buffer[] = []
            req.on('error', error => {
                console.error('Management request error:', error)
            })
            req.on('data', (chunk: Buffer) => chunks.push(chunk))
            req.on('end', () => {
                const newTarget = Buffer.concat(chunks).toString('utf-8').trim()
                if (!newTarget) {
                    res.statusCode = 400
                    res.end('400 Bad Request: body must be the new target URL')
                    return
                }
                setTarget(newTarget)
                res.statusCode = 200
                res.end(`OK: target is now ${newTarget}`)
            })
        } else {
            res.statusCode = 404
            res.end('404 Not Found')
        }
    })

    return server
}
