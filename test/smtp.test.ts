import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls'
import type { OutboundMessage } from '@ketvietlab/ketjs'
import { smtpTransport } from '@ketvietlab/ketjs/smtp'

// These credentials are fixtures for a loopback-only SMTP relay.
const key = readFileSync('test/fixtures/smtp/localhost-key.pem')
const cert = readFileSync('test/fixtures/smtp/localhost-cert.pem')
const host = '127.0.0.1'
const username = 'test-mail-user'
const password = 'test-mail-password'
const encode = (value: string) => Buffer.from(value).toString('base64')
const plainAuth = encode(`\0${username}\0${password}`)
const message: OutboundMessage = {
  idempotencyKey: 'smtp-test-delivery',
  from: { address: 'sender@example.test', name: 'Người gửi' },
  to: [{ address: 'reader@example.test' }],
  cc: [{ address: 'rejected@example.test' }],
  bcc: [{ address: 'hidden@example.test' }],
  replyTo: { address: 'reply@example.test' },
  subject: 'Tiếng Việt',
  text: 'Line one\n.\nLine three',
  html: '<p>Hello</p>',
  headers: { 'X-Test': 'smtp-transport' },
}

type RelayOptions = {
  security?: 'starttls' | 'implicit' | 'none'
  hang?: 'greeting' | 'tls' | 'quit'
  rejectAuth?: boolean
  rejectAll?: boolean
  challengePlain?: boolean
}

async function relay(t: TestContext, options: RelayOptions = {}) {
  const { security = 'starttls' } = options
  const sockets = new Set<Socket>()
  const commands: Array<{ line: string; encrypted: boolean }> = []
  const messages: string[] = []
  const secureContext = createSecureContext({ key, cert })
  let connectionCount = 0

  function handle(socket: Socket, encrypted: boolean, greet: boolean) {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    let buffer = ''
    let auth: 'plain' | 'username' | 'password' | undefined
    let body: string[] | undefined
    const reply = (line: string) => socket.write(`${line}\r\n`)
    const authResult = (valid: boolean, data: string) =>
      valid && !options.rejectAuth
        ? '235 Authentication succeeded'
        : `535 Authentication failed ${password} ${data}`

    function receive(chunk: Buffer) {
      buffer += chunk.toString()
      let end = buffer.indexOf('\r\n')
      while (end >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (body) {
          if (line === '.') {
            messages.push(body.join('\r\n'))
            body = undefined
            reply('250 Queued')
          } else body.push(line)
        } else {
          commands.push({ line, encrypted })
          if (auth === 'username') {
            assert.equal(line, encode(username))
            auth = 'password'
            reply('334 UGFzc3dvcmQ6')
          } else if (auth) {
            reply(authResult(line === (auth === 'plain' ? plainAuth : encode(password)), line))
            auth = undefined
          } else if (line.startsWith('EHLO ')) {
            socket.write('250-loop')
            setImmediate(() => {
              socket.write('back\r\n')
              if (encrypted) reply('250 AUTH LOGIN PLAIN')
              else reply(security === 'starttls' ? '250 STARTTLS' : '250 AUTH PLAIN')
            })
          } else if (line === 'STARTTLS') {
            reply('220 Ready to start TLS')
            socket.off('data', receive)
            if (options.hang !== 'tls')
              handle(new TLSSocket(socket, { isServer: true, secureContext }), true, false)
            return
          } else if (line.startsWith('AUTH PLAIN ')) {
            if (options.challengePlain) {
              auth = 'plain'
              reply('334 ')
            } else {
              const data = line.slice('AUTH PLAIN '.length)
              reply(authResult(data === plainAuth, data))
            }
          } else if (line === 'AUTH LOGIN') {
            auth = 'username'
            reply('334 VXNlcm5hbWU6')
          } else if (line.startsWith('MAIL FROM:')) reply('250 Sender OK')
          else if (line.startsWith('RCPT TO:')) {
            reply(
              options.rejectAll || line.includes('rejected@')
                ? '550 Mailbox unavailable'
                : '250 Recipient OK',
            )
          } else if (line === 'DATA') {
            body = []
            reply('354 Send message')
          } else if (line === 'QUIT') {
            if (options.hang !== 'quit') socket.end('221 Goodbye\r\n')
          } else reply('500 Invalid command')
        }
        end = buffer.indexOf('\r\n')
      }
    }

    socket.on('data', receive)
    if (greet && options.hang !== 'greeting') reply('220 loopback ready')
  }

  const server =
    security === 'implicit'
      ? createTlsServer({ key, cert }, (socket) => handle(socket, true, true))
      : createServer((socket) => handle(socket, false, true))
  server.on('connection', (socket) => {
    connectionCount++
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  })
  server.listen(0, host)
  await once(server, 'listening')
  return {
    port: (server.address() as AddressInfo).port,
    commands,
    messages,
    connections: () => connectionCount,
  }
}

test('upgrades with STARTTLS before AUTH PLAIN and submits multipart mail', async (t) => {
  const { port, commands, messages } = await relay(t, { challengePlain: true })
  const transport = smtpTransport({ host, port, ca: cert, auth: { username, password } })
  const receipt = await transport.send(message)
  assert.equal(transport.name, 'smtp')
  assert.deepEqual(commands, [
    { line: `EHLO [${host}]`, encrypted: false },
    { line: 'STARTTLS', encrypted: false },
    { line: `EHLO [${host}]`, encrypted: true },
    { line: `AUTH PLAIN ${plainAuth}`, encrypted: true },
    { line: plainAuth, encrypted: true },
    { line: 'MAIL FROM:<sender@example.test>', encrypted: true },
    { line: 'RCPT TO:<reader@example.test>', encrypted: true },
    { line: 'RCPT TO:<rejected@example.test>', encrypted: true },
    { line: 'RCPT TO:<hidden@example.test>', encrypted: true },
    { line: 'DATA', encrypted: true },
    { line: 'QUIT', encrypted: true },
  ])
  assert.equal(messages.length, 1)
  const [data] = messages
  assert.ok(data.includes(`Message-ID: ${receipt.providerMessageId}\r\n`))
  assert.ok(data.includes(`Subject:\r\n =?UTF-8?B?${encode(message.subject)}?=`))
  assert.match(data, /Content-Type: multipart\/alternative; boundary="ketjs-[\da-f-]+"/)
  assert.match(data, /Content-Type: text\/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64/)
  assert.match(data, /Content-Type: text\/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64/)
  assert.ok(data.includes(`\r\n\r\n${encode('Line one\r\n.\r\nLine three')}\r\n`))
  assert.ok(data.includes(`\r\n\r\n${encode('<p>Hello</p>')}\r\n`))
  assert.match(data, /X-Test: smtp-transport/)
  assert.match(data, /Reply-To:\r\n <reply@example.test>/)
  assert.doesNotMatch(data, /Bcc:|hidden@example\.test/i)
  assert.deepEqual(receipt.accepted, ['reader@example.test', 'hidden@example.test'])
  assert.deepEqual(receipt.rejected, [{ address: 'rejected@example.test', reason: 'SMTP reply 550' }])
  assert.equal(receipt.deduplicated, false)
  assert.equal(new Date(receipt.acceptedAt).toISOString(), receipt.acceptedAt)
})

test('uses AUTH LOGIN over implicit TLS and sends plain text without a multipart wrapper', async (t) => {
  const { port, commands, messages } = await relay(t, { security: 'implicit' })
  await smtpTransport({
    host,
    port,
    security: 'implicit',
    ca: cert,
    clientName: 'client.example.test',
    servername: 'localhost',
    auth: { username, password, mechanism: 'login' },
  }).send({ ...message, html: undefined })
  assert.ok(commands.every(({ encrypted }) => encrypted))
  assert.deepEqual(
    commands.slice(0, 4).map(({ line }) => line),
    ['EHLO client.example.test', 'AUTH LOGIN', encode(username), encode(password)],
  )
  assert.match(messages[0], /Content-Type: text\/plain/)
  assert.doesNotMatch(messages[0], /multipart\/alternative/)
})

test('sanitizes authentication failures and stops before the envelope', async (t) => {
  const { port, commands } = await relay(t, { rejectAuth: true })
  await assert.rejects(smtpTransport({ host, port, ca: cert, auth: { username, password } }).send(message), {
    code: 'E_TRANSPORT_SMTP',
    message: 'SMTP authentication failed (reply 535)',
  })
  assert.equal(commands.length, 4)
})

test('refuses plaintext and unverifiable TLS before disclosing authentication', async (t) => {
  const plaintext = await relay(t, { security: 'none' })
  const encrypted = await relay(t, { security: 'implicit' })
  const options = { host, auth: { username, password } }
  await assert.rejects(smtpTransport({ ...options, port: plaintext.port }).send(message), {
    message: 'SMTP server does not advertise STARTTLS',
  })
  for (const tls of [{}, { ca: cert, servername: '127.0.0.2' }]) {
    await assert.rejects(
      smtpTransport({ ...options, port: encrypted.port, security: 'implicit', ...tls }).send(message),
      {
        message: 'SMTP connection failed',
      },
    )
  }
  assert.equal(plaintext.commands.length, 1)
  assert.equal(encrypted.commands.length, 0)
})

test('enforces one send deadline during the greeting and TLS upgrade', async (t) => {
  for (const hang of ['greeting', 'tls'] as const) {
    const { port, commands } = await relay(t, { hang })
    await assert.rejects(smtpTransport({ host, port, ca: cert, timeoutMs: 500 }).send(message), {
      code: 'E_TRANSPORT_SMTP_TIMEOUT',
    })
    assert.equal(commands.at(-1)?.line, hang === 'tls' ? 'STARTTLS' : undefined)
  }
})

test('honors abort signals and keeps the reason out of transport errors', async (t) => {
  const { port } = await relay(t, { hang: 'greeting' })
  const transport = smtpTransport({ host, port, ca: cert })
  const controller = new AbortController()
  const send = transport.send(message, { signal: controller.signal })
  controller.abort('private reason')
  await assert.rejects(send, { code: 'E_TRANSPORT_SMTP_ABORTED', message: 'SMTP send aborted' })
  await assert.rejects(transport.send(message, { signal: controller.signal }), {
    code: 'E_TRANSPORT_SMTP_ABORTED',
  })
})

test('fails before DATA when all recipients are rejected and succeeds after acceptance even if QUIT stalls', async (t) => {
  const rejected = await relay(t, { rejectAll: true })
  const accepted = await relay(t, { hang: 'quit' })
  await assert.rejects(smtpTransport({ host, port: rejected.port, ca: cert }).send(message), {
    code: 'E_TRANSPORT_SMTP',
    message: /^SMTP rejected every recipient/,
  })
  assert.ok(rejected.commands.every(({ line }) => line !== 'DATA'))
  const receipt = await smtpTransport({ host, port: accepted.port, ca: cert, timeoutMs: 500 }).send(message)
  assert.equal(accepted.messages.length, 1)
  assert.equal(accepted.commands.at(-1)?.line, 'QUIT')
  assert.ok(receipt.accepted.includes('reader@example.test'))
})

test('rejects unsafe headers and mailboxes before opening a connection', async (t) => {
  const server = await relay(t)
  const transport = smtpTransport({ host, port: server.port, ca: cert })
  const invalid: Partial<OutboundMessage>[] = [
    { subject: 'Hello\r\nBcc: hidden@example.test' },
    { from: { address: 'sender@example.test', name: 'Sender\nBcc: hidden@example.test' } },
    { to: [{ address: 'reader@example.test> <hidden@example.test' }] },
    { headers: { 'X-Custom': 'hello\r\nBcc: hidden@example.test' } },
    { headers: { 'x-invalid:name': 'invalid name' } },
    { headers: { bCC: 'hidden@example.test' } },
  ]
  for (const fields of invalid) {
    await assert.rejects(transport.send({ ...message, ...fields }), { code: 'E_TRANSPORT_MESSAGE' })
  }
  assert.equal(server.connections(), 0)
})
