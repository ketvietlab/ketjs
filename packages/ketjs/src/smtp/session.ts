import type { Socket } from 'node:net'
import { connect as connectTls } from 'node:tls'
import type { ConnectionOptions } from 'node:tls'
import { KetError } from '../kernel/errors.ts'

type Reply = { code: number; lines: string[] }

export function smtpError(message: string, code = 'E_TRANSPORT_SMTP'): KetError {
  return new KetError({ code, message })
}

export function expectReply(reply: Reply, code: number, phase: string): Reply {
  if (reply.code !== code) throw smtpError(`SMTP ${phase} failed (reply ${reply.code})`)
  return reply
}

export class SmtpSession {
  socket: Socket
  #signal?: AbortSignal
  #timer: ReturnType<typeof setTimeout>
  #failure?: KetError
  #pending?: PromiseWithResolvers<Reply>
  #upgrade?: PromiseWithResolvers<void>
  #buffer = ''
  #code?: number
  #lines: string[] = []
  #replyBytes = 0

  constructor(socket: Socket, timeoutMs: number, signal?: AbortSignal) {
    this.socket = socket
    this.#signal = signal
    this.#timer = setTimeout(() => {
      this.#fail(smtpError('SMTP send timed out', 'E_TRANSPORT_SMTP_TIMEOUT'))
    }, timeoutMs)
    this.#listen(socket)
    signal?.addEventListener('abort', this.#abort, { once: true })
    if (signal?.aborted) this.#abort()
  }

  #listen(socket: Socket): void {
    // Raw errors and server text may contain connection details or echoed credentials.
    socket.on('error', () => this.#fail(smtpError('SMTP connection failed')))
    socket.on('close', () => this.#fail(smtpError('SMTP connection closed')))
    socket.on('data', this.#onData)
  }

  #abort = (): void => this.#fail(smtpError('SMTP send aborted', 'E_TRANSPORT_SMTP_ABORTED'))

  #fail(error: KetError): void {
    if (this.#failure) return
    this.#failure = error
    this.#pending?.reject(error)
    this.#upgrade?.reject(error)
    this.close()
  }

  #onData = (chunk: Buffer): void => {
    if (this.#failure) return
    this.#replyBytes += chunk.length
    if (!this.#pending || this.#replyBytes > 32_768) {
      this.#fail(smtpError('Unexpected or oversized SMTP reply'))
      return
    }

    this.#buffer += chunk.toString('latin1')
    let end = this.#buffer.indexOf('\r\n')
    while (end >= 0) {
      const line = this.#buffer.slice(0, end)
      this.#buffer = this.#buffer.slice(end + 2)
      const match = /^([2-5][0-5][0-9])(?:([ -])([^\r\n]*))?$/.exec(line)
      const code = Number(match?.[1])
      if (!match || (this.#code !== undefined && this.#code !== code)) {
        this.#fail(smtpError('Malformed SMTP reply'))
        return
      }
      this.#code = code
      this.#lines.push(match[3] ?? '')
      if (match[2] !== '-') {
        if (this.#buffer) {
          this.#fail(smtpError('Unexpected data after SMTP reply'))
          return
        }
        this.#pending.resolve({ code, lines: this.#lines })
        this.#pending = undefined
        this.#code = undefined
        this.#lines = []
        this.#replyBytes = 0
        return
      }
      end = this.#buffer.indexOf('\r\n')
    }
  }

  #exchange(data?: string): Promise<Reply> {
    if (this.#failure) return Promise.reject(this.#failure)
    const pending = Promise.withResolvers<Reply>()
    this.#pending = pending
    if (data !== undefined) this.socket.write(data)
    return pending.promise
  }

  greeting(): Promise<Reply> {
    return this.#exchange()
  }

  command(line: string): Promise<Reply> {
    return this.#exchange(`${line}\r\n`)
  }

  data(message: string): Promise<Reply> {
    return this.#exchange(message)
  }

  async startTls(options: ConnectionOptions): Promise<void> {
    if (this.#failure) throw this.#failure
    this.socket.off('data', this.#onData)
    const upgrade = Promise.withResolvers<void>()
    try {
      this.socket = connectTls({ ...options, socket: this.socket }, upgrade.resolve)
    } catch {
      throw smtpError('SMTP TLS setup failed')
    }
    this.#upgrade = upgrade
    this.#listen(this.socket)
    await upgrade.promise
    this.#upgrade = undefined
  }

  close(): void {
    clearTimeout(this.#timer)
    this.#signal?.removeEventListener('abort', this.#abort)
    this.socket.destroy()
  }
}
