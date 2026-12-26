import { createTransport, type Transporter } from 'nodemailer';
import { config } from './config.ts';

let transport: Transporter | undefined;

export async function mail(to: string, subject: string, text: string): Promise<boolean> {
  if (!config.smtpUrl) return false;
  transport ??= createTransport(config.smtpUrl);
  await transport.sendMail({ from: config.mailFrom, to, subject, text });
  return true;
}
