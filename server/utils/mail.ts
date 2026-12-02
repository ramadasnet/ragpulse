import nodemailer, {type Transporter} from "nodemailer"
import logger from "./logger"

const cloudflareSmtpHost = "smtp.mx.cloudflare.net"

let transporter: Transporter | null | undefined
let sender = ""

/**
 * SMTP settings, defaulting to Cloudflare Email Service. Empty values (e.g. `RAG_smtp_host=` in .env) use the defaults.
 * Without a password, the default Cloudflare server uses the CLOUDFLARE_API_TOKEN environment variable; other servers never get it.
 */
export function getSmtpSettings() {
    const {smtp, public: pub} = useRuntimeConfig()
    const host = String(smtp.host || cloudflareSmtpHost)
    const port = Number(smtp.port) || 465
    const secureSetting = String(smtp.secure ?? "")
    const user = String(smtp.user || "api_token")
    // Port 465 uses implicit TLS, other ports STARTTLS, unless smtp.secure is set
    const secure = secureSetting === "" ? port === 465 : secureSetting === "true"
    const cloudflare = host === cloudflareSmtpHost && port === 465 && secure && user === "api_token"
    const pass = String(smtp.pass || (cloudflare && process.env.CLOUDFLARE_API_TOKEN) || "")
    return {
        host,
        port,
        secure,
        user,
        pass,
        from: String(smtp.from || (user.includes("@") ? `${pub.appName} <${user}>` : ""))
    }
}

function getTransporter(): Transporter | null {
    if (transporter !== undefined) return transporter
    const smtp = getSmtpSettings()
    // Cloudflare needs the API token as password; other servers may accept mail without authentication
    if (!smtp.from || (!smtp.pass && smtp.host === cloudflareSmtpHost)) {
        transporter = null
        return null
    }
    sender = smtp.from
    transporter = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: smtp.pass ? {user: smtp.user, pass: smtp.pass} : undefined
    })
    return transporter
}

export function isMailConfigured(): boolean {
    return !!getTransporter()
}

export interface MailOptions {
    to: string
    subject: string
    text: string
    html?: string
    replyTo?: string
}

/** Sends an email. Returns false (and logs) when SMTP is not configured or sending fails. */
export async function sendMail(opts: MailOptions): Promise<boolean> {
    const t = getTransporter()
    if (!t) {
        logger.warn("Mailer.send", "SMTP not configured, skipping email", opts.to, opts.subject)
        return false
    }
    try {
        await t.sendMail({
            from: sender,
            to: opts.to,
            subject: opts.subject,
            text: opts.text,
            html: opts.html,
            replyTo: opts.replyTo
        })
        return true
    } catch (err: any) {
        logger.error("Mailer.send", `Failed sending to ${opts.to}`, opts.subject, err)
        return false
    }
}

export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[c]!)
}

/**
 * Absolute URL for a path on the admin or chat instance (public.adminUrl / public.chatUrl settings).
 * One server without an app split (RAGPULSE_APP unset) serves both apps, so either configured URL works there.
 * Without any configured URL the link stays relative, which breaks it in emails, so a warning is logged.
 */
export function publicUrl(app: "admin" | "chat", path: string): string {
    const config = useRuntimeConfig()
    const {adminUrl, chatUrl} = config.public
    const other = config.appTarget ? "" : app === "admin" ? chatUrl : adminUrl
    const base = String((app === "admin" ? adminUrl : chatUrl) || other || "").replace(/\/+$/, "")
    if (!base) logger.warn("Mail.url", `RAG_public_${app}Url is not set, the link to ${path} is relative`)
    return `${base}${path}`
}
