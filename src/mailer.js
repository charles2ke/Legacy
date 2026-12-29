import nodemailer from 'nodemailer';

// Nodemailer's own timeouts apply to each step of a send separately and allow
// minutes in total, so a whole send is also abandoned after this long.
export const SEND_TIMEOUT_MS = 30 * 1000;

export function createMailer(config, { logger = console, sendTimeoutMs = SEND_TIMEOUT_MS } = {}) {
  const transport = config.smtp ? nodemailer.createTransport(config.smtp) : null;
  const send = (message) =>
    transport.sendMail({ from: config.smtp.from, ...message, signal: AbortSignal.timeout(sendTimeoutMs) });

  return {
    configured: Boolean(transport || config.devRecoveryLog),
    // Signs in to the mail server without sending anything.
    async verify() {
      if (!transport) throw new Error('SMTP is not configured');
      await transport.verify();
    },
    async sendTest(email) {
      if (!transport) throw new Error('SMTP is not configured');
      return send({
        to: email,
        subject: 'Legacy test message',
        text: `This is a test from ${config.appBaseUrl}. If you can read it, email delivery works.`,
      });
    },
    async sendPasswordReset(email, token) {
      const resetUrl = new URL('/reset.html', config.appBaseUrl);
      resetUrl.searchParams.set('token', token);
      if (transport) {
        return send({
          to: email,
          subject: 'Reset your Legacy password',
          text: `Use this single-use link within 30 minutes to reset your password:\n\n${resetUrl}\n\nIf you did not request this, ignore this message.`,
        });
      }
      if (config.devRecoveryLog) {
        logger.info(`[local recovery only] ${email}: ${resetUrl}`);
        return null;
      }
      throw new Error('Password recovery delivery is not configured');
    },
    async sendEmailVerification(email, token) {
      const verifyUrl = new URL('/verify.html', config.appBaseUrl);
      verifyUrl.searchParams.set('token', token);
      if (transport) {
        return send({
          to: email,
          subject: 'Verify your email address for Legacy',
          text: `Open this link within 24 hours and press the button to verify your email address:\n\n${verifyUrl}\n\nIf you did not create a Legacy account, ignore this message.`,
        });
      }
      if (config.devRecoveryLog) logger.info(`[local verification only] ${email}: ${verifyUrl}`);
      return null;
    },
    // Sent only through SMTP, like decision emails. The reason a contact gives
    // stays in the application.
    async sendLegacyContactNotice(email, { event, otherEmail }) {
      if (!transport) return null;
      const accountUrl = new URL('/account.html', config.appBaseUrl);
      const notices = {
        invited: [
          'You have been named as a legacy contact',
          `${otherEmail} named you as their legacy contact on Legacy: someone who can ask to take down their published profiles when they no longer can.\n\nTo accept or decline, sign in or create an account with this email address and verify it:\n\n${accountUrl}\n\nIf you do not know this person, you can ignore this message.`,
        ],
        requested: [
          'Your legacy contact has asked for a handover',
          `${otherEmail} has asked to look after your Legacy profiles. If you do nothing, a moderator can approve this after 30 days, and your contact could then unpublish or delete your profiles. They can never publish anything or read your drafts.\n\nTo decline the request or remove your legacy contact, sign in:\n\n${accountUrl}`,
        ],
        approved: [
          'Your handover request was approved',
          `You can now unpublish or delete the profiles of ${otherEmail} from your account page:\n\n${accountUrl}`,
        ],
        refused: [
          'Your handover request was not approved',
          `A moderator did not approve your request about ${otherEmail}. Sign in to read their note:\n\n${accountUrl}`,
        ],
        handed_over: [
          'Your legacy contact can now manage your profiles',
          `A moderator approved the request from ${otherEmail}, who can now unpublish or delete your profiles. If this is wrong, sign in and remove your legacy contact:\n\n${accountUrl}`,
        ],
      };
      const [subject, text] = notices[event];
      return send({ to: email, subject, text });
    },
    // Sent only through SMTP. The moderator's feedback and identity stay in
    // the application, where the owner reads them after signing in.
    async sendProfileDecision(email, { decision, name, slug }) {
      if (!transport) return null;
      if (decision === 'approved') {
        const profileUrl = new URL('/profile.html', config.appBaseUrl);
        profileUrl.searchParams.set('slug', slug);
        return send({
          to: email,
          subject: 'Your Legacy profile is published',
          text: `A moderator approved your profile "${name}". It is now public:\n\n${profileUrl}\n\nLater edits are reviewed before they replace this version, and you can unpublish it from your dashboard at any time.`,
        });
      }
      const dashboardUrl = new URL('/dashboard.html', config.appBaseUrl);
      if (decision === 'unpublished') {
        return send({
          to: email,
          subject: 'Your Legacy profile was unpublished',
          text: `A moderator unpublished your profile "${name}" after a report. It is no longer public, and your draft is kept. Sign in to read why:\n\n${dashboardUrl}`,
        });
      }
      return send({
        to: email,
        subject: 'Changes requested for your Legacy profile',
        text: `A moderator asked for changes to your profile "${name}". Sign in to read their feedback, then edit the draft and submit it again:\n\n${dashboardUrl}`,
      });
    },
  };
}
