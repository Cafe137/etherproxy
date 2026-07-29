#!/usr/bin/env node

import { Arrays } from 'cafe-utility'
import { Console } from 'console'
import { createWriteStream, writeFileSync } from 'fs'
import { createManagementServer } from './management'
import { createProxy } from './proxy'

const hostname = Arrays.requireStringArgument(process.argv, 'hostname')
const port = Arrays.requireNumberArgument(process.argv, 'port')
const target = Arrays.requireStringArgument(process.argv, 'target')
const ttl = Arrays.requireNumberArgument(process.argv, 'ttl')
const timeout = Arrays.requireNumberArgument(process.argv, 'timeout')
const telegramToken = Arrays.getArgument(process.argv, 'telegram-token', process.env, 'TELEGRAM_TOKEN')
const telegramChatId = Arrays.getArgument(process.argv, 'telegram-chat-id', process.env, 'TELEGRAM_CHAT_ID')
const telegramName = Arrays.getArgument(process.argv, 'telegram-name', process.env, 'TELEGRAM_NAME')
const maxBodySize =
    Arrays.getNumberArgument(process.argv, 'max-body-size', process.env, 'MAX_BODY_SIZE') ?? 1 * 1024 * 1024
const verbose = Arrays.getBooleanArgument(process.argv, 'verbose')
const record = Arrays.getBooleanArgument(process.argv, 'record')
const metrics = Arrays.getBooleanArgument(process.argv, 'metrics')
const managementPort = Arrays.getNumberArgument(process.argv, 'management-port')

if (record) {
    const writeStream = createWriteStream(`etherproxy-${new Date().toISOString().replace(/:/g, '-')}.log`)

    const originalConsoleLog = console.log
    const originalConsoleError = console.error

    const logger = new Console({
        stdout: writeStream,
        stderr: writeStream
    })

    console.log = (...args) => {
        const date = new Date()
        logger.log(date.toISOString(), 'info', ...args)
        originalConsoleLog(date.toISOString(), 'info', ...args)
    }

    console.error = (...args) => {
        const date = new Date()
        logger.error(date.toISOString(), 'error', ...args)
        originalConsoleError(date.toISOString(), 'error', ...args)
    }
}

const { server, setTarget } = createProxy({
    target,
    ttl,
    timeout,
    maxBodySize,
    onMetrics: metrics
        ? snapshot => {
              const filename = `etherproxy-metrics-${snapshot.timestamp.replace(/:/g, '-')}.json`
              writeFileSync(filename, JSON.stringify(snapshot, null, 2))
          }
        : undefined,
    onError: (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`Port ${port} is already in use.`)
        } else {
            console.error('Server error:', err)
        }
        process.exit(1)
    },
    telegramToken: telegramToken ?? undefined,
    telegramChatId: telegramChatId ?? undefined,
    telegramName: telegramName ?? undefined,
    verbose: verbose ?? undefined
})
server.listen(port, hostname, () => {
    console.log(`Etherproxy is running on ${hostname}:${port}`)
})

if (managementPort) {
    const management = createManagementServer(url => {
        setTarget(url)
        console.log(`Management: target changed to ${url}`)
    })
    management.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`Management port ${managementPort} is already in use.`)
        } else {
            console.error('Management server error:', err)
        }
        process.exit(1)
    })
    management.listen(managementPort, '127.0.0.1', () => {
        console.log(`Management server listening on 127.0.0.1:${managementPort}`)
    })
}
