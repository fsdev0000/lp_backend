import tls from 'tls';

export interface SmtpAttachment {
  filename: string;
  content: Buffer | string;
  contentType?: string;
}

export interface SmtpEmailOptions {
  to: string | string[];
  subject: string;
  html: string;
  from?: string;
  attachments?: SmtpAttachment[];
}

export interface SmtpSendResult {
  ok: boolean;
  /** True when the message was handed over but the server never confirmed it: it may have been delivered. */
  uncertain: boolean;
  error?: string;
}

/** True when SMTP_PASS is set. There is no built-in password: without it nothing is sent. */
export function isSmtpConfigured(): boolean {
  return Boolean((process.env.SMTP_PASS || '').replace(/\s+/g, ''));
}

/** Header values must stay on one line, or a CR/LF in a title or name starts new headers or SMTP commands. */
function oneLine(value: string): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

/** Envelope addresses: one line, and no angle brackets that could close `<...>` early. */
function envelopeAddress(value: string): string {
  return oneLine(value).replace(/[<>]/g, '');
}

/** CRLF line endings, then dot-stuffing (RFC 5321 4.5.2), so no body line can end the DATA early. */
function toSmtpData(content: string): string {
  return content.replace(/\r\n|\r|\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
}

/**
 * Robust zero-dependency SMTP client using Node.js built-in TLS.
 * Automatically dispatches HTML emails via Google Workspace / SMTP.
 */
export async function sendSmtpEmail(options: SmtpEmailOptions): Promise<boolean> {
  const result = await sendSmtpEmailWithResult(options);
  return result.ok;
}

/**
 * Same as sendSmtpEmail, but says whether a failed send may still have been delivered
 * (connection lost or timed out after the message was handed over), so the outbox doesn't resend it blindly.
 */
export async function sendSmtpEmailWithResult(options: SmtpEmailOptions): Promise<SmtpSendResult> {
  if (!isSmtpConfigured()) {
    // No built-in password: report a failed send instead of throwing, so callers keep their boolean contract.
    console.warn('[SmtpDispatcher] SMTP_PASS is not set: email is disabled in this environment.');
    return { ok: false, uncertain: false, error: 'SMTP_PASS is not set' };
  }
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT) || 465;
  const user = envelopeAddress(process.env.SMTP_USER || 'info@leadersperformance.ae');
  const pass = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
  const from = oneLine(options.from || process.env.SMTP_FROM || 'Leaders Performance Content Ops <info@leadersperformance.ae>');
  const subject = oneLine(options.subject);

  const recipients = (Array.isArray(options.to) ? options.to : options.to.split(','))
    .map((e) => envelopeAddress(e))
    .filter(Boolean);

  if (recipients.length === 0) {
    console.warn('[SmtpDispatcher] No valid recipients provided.');
    return { ok: false, uncertain: false, error: 'No valid recipients' };
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: SmtpSendResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const client = tls.connect(port, host, {}, () => {
        // Connected to TLS port
      });

      let step = 0;
      let rcptIndex = 0;

      client.on('data', (data) => {
        const msg = data.toString();

        if (step === 0 && msg.startsWith('220')) {
          step = 1;
          client.write(`EHLO leadersperformance.ae\r\n`);
        } else if (step === 1 && msg.startsWith('250')) {
          step = 2;
          client.write(`AUTH LOGIN\r\n`);
        } else if (step === 2 && msg.startsWith('334')) {
          step = 3;
          client.write(Buffer.from(user).toString('base64') + '\r\n');
        } else if (step === 3 && msg.startsWith('334')) {
          step = 4;
          client.write(Buffer.from(pass).toString('base64') + '\r\n');
        } else if (step === 4 && msg.startsWith('235')) {
          // Authentication successful, start mail transaction
          step = 5;
          client.write(`MAIL FROM:<${user}>\r\n`);
        } else if (step === 5 && msg.startsWith('250')) {
          // Add first recipient
          step = 6;
          client.write(`RCPT TO:<${recipients[rcptIndex]}>\r\n`);
        } else if (step === 6 && msg.startsWith('250')) {
          rcptIndex++;
          if (rcptIndex < recipients.length) {
            client.write(`RCPT TO:<${recipients[rcptIndex]}>\r\n`);
          } else {
            step = 7;
            client.write(`DATA\r\n`);
          }
        } else if (step === 7 && msg.startsWith('354')) {
          step = 8;
          let mimeBody: string;

          if (options.attachments && options.attachments.length > 0) {
            const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).substring(2)}`;
            const headerLines = [
              `From: ${from}`,
              `To: ${recipients.join(', ')}`,
              `Subject: ${subject}`,
              `MIME-Version: 1.0`,
              `Content-Type: multipart/mixed; boundary="${boundary}"`,
              ``,
              `--${boundary}`,
              `Content-Type: text/html; charset=UTF-8`,
              `Content-Transfer-Encoding: 8bit`,
              ``,
              options.html,
              ``,
            ];

            for (const att of options.attachments) {
              const fileContent = Buffer.isBuffer(att.content)
                ? att.content
                : Buffer.from(att.content, 'utf-8');
              const base64Data = fileContent.toString('base64');
              const mimeType = oneLine(att.contentType || 'application/octet-stream');
              const filename = oneLine(att.filename).replace(/"/g, '');

              headerLines.push(`--${boundary}`);
              headerLines.push(`Content-Type: ${mimeType}; name="${filename}"`);
              headerLines.push(`Content-Disposition: attachment; filename="${filename}"`);
              headerLines.push(`Content-Transfer-Encoding: base64`);
              headerLines.push(``);
              // Split base64 into standard 76-char chunks
              for (let i = 0; i < base64Data.length; i += 76) {
                headerLines.push(base64Data.substring(i, i + 76));
              }
              headerLines.push(``);
            }

            headerLines.push(`--${boundary}--`);
            mimeBody = headerLines.join('\r\n');
          } else {
            mimeBody = [
              `From: ${from}`,
              `To: ${recipients.join(', ')}`,
              `Subject: ${subject}`,
              `MIME-Version: 1.0`,
              `Content-Type: text/html; charset=UTF-8`,
              ``,
              options.html,
            ].join('\r\n');
          }

          client.write(`${toSmtpData(mimeBody)}\r\n.\r\n`);
        } else if (step === 8 && msg.startsWith('250')) {
          console.log(`[SmtpDispatcher] Email delivered successfully to: ${recipients.join(', ')}`);
          client.write(`QUIT\r\n`);
          finish({ ok: true, uncertain: false });
        } else if (msg.startsWith('5') || msg.startsWith('4')) {
          console.error(`[SmtpDispatcher] SMTP error at step ${step}:`, msg.trim());
          client.destroy();
          finish({ ok: false, uncertain: false, error: `SMTP error at step ${step}: ${msg.trim().slice(0, 200)}` });
        }
      });

      client.on('error', (err) => {
        console.error(`[SmtpDispatcher] Connection error:`, err.message);
        finish({ ok: false, uncertain: step === 8, error: `Connection error: ${err.message}` });
      });

      // 15 second safety timeout
      setTimeout(() => {
        if (!client.destroyed) {
          client.destroy();
          finish({ ok: false, uncertain: step === 8, error: `Timed out at step ${step}` });
        }
      }, 15000);
    } catch (err: any) {
      console.error(`[SmtpDispatcher] Unexpected error:`, err?.message);
      finish({ ok: false, uncertain: false, error: err?.message || 'Unexpected SMTP error' });
    }
  });
}
