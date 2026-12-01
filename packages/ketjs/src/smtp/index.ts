import { connect, isIP } from 'node:net'
import { checkServerIdentity, connect as connectTls } from 'node:tls'
import type { ConnectionOptions } from 'node:tls'
import type { OutboundTransport, TransportReceipt } from '../server/transport/types.ts'
import { smtpDomain, smtpMessage } from './message.ts'
import { expectReply, smtpError, SmtpSession } from './session.ts'

export type SmtpTransportOptions = {
  host: string
  port?: number
  /** Require STARTTLS (default) or start TLS at connect time. */
  security?: 'starttls' | 'implicit'
  /** EHLO name. Defaults to the local connection's address literal. */
  clientName?: string
  /** TLS certificate identity and DNS SNI override. Defaults to host. */
  servername?: string
  ca?: ConnectionOptions['ca']
  /** Deadline in milliseconds for one send, including connect and TLS. Defaults to 30,000. */
  timeoutMs?: number
  auth?: { username: string; password: string; mechanism?: 'plain' | 'login' }
}

const base64 = (value: string): string => Buffer.from(value).toString('base64')

async function authenticate(
  session: SmtpSession,
  extensions: string[],
  { username, password, mechanism }: NonNullable<SmtpTransportOptions['auth']>,
): Promise<void> {
  const supported = extensions.flatMap((line) => /^AUTH[ =]+(.+)$/.exec(line)?.[1].trim().split(/\s+/) ?? [])
  const selected =
    mechanism?.toUpperCase() ?? ['PLAIN', 'LOGIN'].find((candidate) => supported.includes(candidate))
  if (!selected || !supported.includes(selected))
    throw smtpError('SMTP authentication mechanism is unavailable')

  if (selected === 'PLAIN') {
    const credentials = base64(`\0${username}\0${password}`)
    let reply = await session.command(`AUTH PLAIN ${credentials}`)
    if (reply.code === 334) reply = await session.command(credentials)
    expectReply(reply, 235, 'authentication')
  } else {
    expectReply(await session.command('AUTH LOGIN'), 334, 'authentication')
    expectReply(await session.command(base64(username)), 334, 'authentication')
    expectReply(await session.command(base64(password)), 235, 'authentication')
  }
}

async function ehlo(session: SmtpSession, clientName: string): Promise<string[]> {
  const reply = expectReply(await session.command(`EHLO ${clientName}`), 250, 'EHLO')
  return reply.lines.slice(1).map((line) => line.trim().toUpperCase())
}

/** Open a verified TLS connection per send and submit an email over SMTP. */
export function smtpTransport(options: SmtpTransportOptions): OutboundTransport {
  const { host, security = 'starttls', clientName, ca, timeoutMs = 30_000, auth } = options
  const { port = security === 'implicit' ? 465 : 587, servername = host } = options
  if (
    typeof host !== 'string' ||
    !host ||
    /\s/.test(host) ||
    typeof servername !== 'string' ||
    !servername ||
    /\s/.test(servername) ||
    (security !== 'starttls' && security !== 'implicit') ||
    (clientName !== undefined && (/\s/.test(clientName) || !smtpDomain(clientName))) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  )
    throw smtpError('Invalid SMTP connection options', 'E_TRANSPORT_SMTP_CONFIG')

  const credentials = auth && { ...auth }
  if (
    credentials &&
    (typeof credentials.username !== 'string' ||
      !credentials.username ||
      credentials.username.includes('\0') ||
      typeof credentials.password !== 'string' ||
      !credentials.password ||
      credentials.password.includes('\0') ||
      (credentials.mechanism !== undefined &&
        credentials.mechanism !== 'plain' &&
        credentials.mechanism !== 'login'))
  )
    throw smtpError('Invalid SMTP authentication options', 'E_TRANSPORT_SMTP_CONFIG')

  const tls: ConnectionOptions = {
    host,
    port,
    ca,
    servername: isIP(servername) ? undefined : servername,
    rejectUnauthorized: true,
  }
  // Node omits IP literals from SNI. Verify an explicit IP identity even when it differs from host.
  if (isIP(servername) && servername !== host) {
    tls.checkServerIdentity = (_host, certificate) => checkServerIdentity(servername, certificate)
  }

  return {
    name: 'smtp',
    async send(message, sendOptions) {
      const { data, messageId, sender, recipients } = smtpMessage(message)
      const signal = sendOptions?.signal
      if (signal?.aborted) throw smtpError('SMTP send aborted', 'E_TRANSPORT_SMTP_ABORTED')

      let session: SmtpSession
      try {
        session = new SmtpSession(
          security === 'implicit' ? connectTls(tls) : connect({ host, port }),
          timeoutMs,
          signal,
        )
      } catch {
        throw smtpError('SMTP connection setup failed')
      }

      try {
        expectReply(await session.greeting(), 220, 'greeting')
        const address = session.socket.localAddress ?? ''
        const name = clientName ?? `[${isIP(address) === 6 ? `IPv6:${address}` : address}]`
        let extensions = await ehlo(session, name)
        if (security === 'starttls') {
          if (!extensions.includes('STARTTLS')) throw smtpError('SMTP server does not advertise STARTTLS')
          expectReply(await session.command('STARTTLS'), 220, 'STARTTLS')
          await session.startTls(tls)
          extensions = await ehlo(session, name)
        }
        if (credentials) await authenticate(session, extensions, credentials)

        expectReply(await session.command(`MAIL FROM:<${sender}>`), 250, 'MAIL FROM')
        const accepted: string[] = []
        const rejected: TransportReceipt['rejected'] = []
        for (const address of recipients) {
          const { code } = await session.command(`RCPT TO:<${address}>`)
          if (code === 250 || code === 251 || code === 252) accepted.push(address)
          else if (code >= 400 && code !== 421) rejected.push({ address, reason: `SMTP reply ${code}` })
          else throw smtpError(`SMTP RCPT TO failed (reply ${code})`)
        }
        if (accepted.length === 0)
          throw smtpError(
            `SMTP rejected every recipient (${rejected.map(({ reason }) => reason).join(', ')})`,
          )

        expectReply(await session.command('DATA'), 354, 'DATA')
        expectReply(await session.data(data), 250, 'message submission')
        const acceptedAt = new Date().toISOString()
        // Once DATA is accepted, a disconnect during QUIT must not turn delivery into a retry.
        await session.command('QUIT').catch(() => undefined)
        return { providerMessageId: messageId, acceptedAt, accepted, rejected, deduplicated: false }
      } finally {
        session.close()
      }
    },
  }
}
