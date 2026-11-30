import { isIP } from 'node:net'
import { KetError } from '../kernel/errors.ts'
import { validateOutboundMessage } from '../server/transport/types.ts'
import type { OutboundMessage, TransportAddress } from '../server/transport/types.ts'

const dotAtom = /^[a-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[a-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/i
const quotedLocal = /^"(?:[ !#-[\]-~]|\\[ -~])*"$/
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const standardHeaders = new Set([
  'date',
  'from',
  'sender',
  'reply-to',
  'to',
  'cc',
  'bcc',
  'subject',
  'message-id',
  'mime-version',
])

export function smtpDomain(value: string): boolean {
  if (value.startsWith('[') && value.endsWith(']')) {
    const literal = value.slice(1, -1)
    return isIP(literal) === 4 || (/^IPv6:/i.test(literal) && isIP(literal.slice(5)) === 6)
  }
  return value.length <= 253 && value.split('.').every((label) => domainLabel.test(label))
}

function invalid(message: string): never {
  throw new KetError({ code: 'E_TRANSPORT_MESSAGE', message })
}

function addressDomain({ address }: TransportAddress): string {
  const at = address.lastIndexOf('@')
  const local = address.slice(0, at)
  const domain = address.slice(at + 1)
  if (
    at < 1 ||
    local.length > 64 ||
    address.length > 254 ||
    !(dotAtom.test(local) || quotedLocal.test(local)) ||
    !smtpDomain(domain)
  )
    invalid('SMTP requires a valid ASCII mailbox')
  return domain
}

function headerValue(value: string): string {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if ((code < 32 && code !== 9) || code === 127) invalid('SMTP header value contains a control character')
  }
  return value
}

function encodedWords(value: string): string {
  const words: string[] = []
  let chunk = ''
  for (const character of value) {
    // Keep each Unicode character in a single word and leave room for the charset and encoding.
    if (Buffer.byteLength(chunk + character) > 42) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`)
      chunk = ''
    }
    chunk += character
  }
  if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`)
  return words.join('\r\n ')
}

function mailbox({ address, name }: TransportAddress): string {
  return name ? `${encodedWords(headerValue(name))}\r\n <${address}>` : `<${address}>`
}

function mimePart(type: 'plain' | 'html', body: string): string {
  const base64 = Buffer.from(body.replace(/\r\n|\r|\n/g, '\r\n')).toString('base64')
  const lines = base64.match(/.{1,76}/g) ?? []
  return [
    `Content-Type: text/${type}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    ...lines,
  ].join('\r\n')
}

export function smtpMessage(message: OutboundMessage): {
  data: string
  messageId: string
  sender: string
  recipients: string[]
} {
  validateOutboundMessage(message)
  const to = message.to ?? []
  const cc = message.cc ?? []
  const recipients = [...to, ...cc, ...(message.bcc ?? [])]
  const domain = addressDomain(message.from)
  for (const recipient of [...recipients, ...(message.replyTo ? [message.replyTo] : [])])
    addressDomain(recipient)

  const id = crypto.randomUUID()
  const messageId = `<${id}@${domain}>`
  const subject = headerValue(message.subject)
  const headers = [
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    `From:\r\n ${mailbox(message.from)}`,
    `Subject:${/^[ -~]{0,67}$/.test(subject) ? ` ${subject}` : `\r\n ${encodedWords(subject)}`}`,
    'MIME-Version: 1.0',
  ]
  if (to.length) headers.push(`To:\r\n ${to.map(mailbox).join(',\r\n ')}`)
  if (cc.length) headers.push(`Cc:\r\n ${cc.map(mailbox).join(',\r\n ')}`)
  if (message.replyTo) headers.push(`Reply-To:\r\n ${mailbox(message.replyTo)}`)
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    const key = name.toLowerCase()
    if (!/^[!-9;-~]+$/.test(name) || standardHeaders.has(key) || /^(?:content|resent)-/.test(key))
      invalid('Invalid or reserved SMTP header name')
    const text = headerValue(value)
    headers.push(/^[\t -~]*$/.test(text) ? `${name}: ${text}` : `${name}:\r\n ${encodedWords(text)}`)
  }
  if (headers.some((header) => header.split('\r\n').some((line) => line.length > 998)))
    invalid('SMTP header line exceeds 998 characters')

  const plain = mimePart('plain', message.text)
  const boundary = `ketjs-${id}`
  const body =
    message.html === undefined
      ? plain
      : [
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          plain,
          `--${boundary}`,
          mimePart('html', message.html),
          `--${boundary}--`,
        ].join('\r\n')
  const data = `${headers.join('\r\n')}\r\n${body}`.replace(/^\./gm, '..')
  return {
    data: `${data}\r\n.\r\n`,
    messageId,
    sender: message.from.address,
    recipients: recipients.map(({ address }) => address),
  }
}
