// Account page: confirming the email address, two-step sign-in and legacy contacts.

import { dateText, errorText, message, request, send } from './client.js';
import { el } from './profile-view.js';

function field(form, labelText, control, id, attributes = {}) {
  const label = el('label', labelText);
  label.htmlFor = id;
  control.id = id;
  Object.assign(control, attributes);
  form.append(label, control);
  return control;
}

function button(text, className, onClick) {
  const node = el('button', text, className);
  node.type = onClick ? 'button' : 'submit';
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

/** Runs an action, redraws the section, then reports the outcome. */
function runner(section, redraw) {
  const output = section.querySelector('[data-form-message]');
  return async (action, done) => {
    try {
      await action();
      await redraw();
      message(done, false, output);
    } catch (error) {
      message(errorText(error), true, output);
    }
  };
}

function initEmail(section, user) {
  const body = section.querySelector('[data-body]');
  if (user.emailVerified) {
    body.replaceChildren(el('p', `${user.email} is confirmed.`));
    return;
  }
  const run = runner(section, async () => {});
  body.replaceChildren(
    el('p', `${user.email} is not confirmed yet. Open the link we emailed you, or ask for a new one.`),
    button('Send a new confirmation link', null, () =>
      run(() => send('/api/me/email-verification', 'POST'), 'Sent. Check your email for the link.'),
    ),
  );
}

function initTwoFactor(section, user) {
  const body = section.querySelector('[data-body]');
  const output = section.querySelector('[data-form-message]');

  const showRecoveryCodes = (codes) => {
    const list = el('ul', null, 'code-list');
    for (const code of codes) {
      const item = el('li');
      item.append(el('code', code));
      list.append(item);
    }
    body.replaceChildren(
      el('p', 'Two-step sign-in is on. Save these recovery codes somewhere safe now: they are not shown again.', 'note'),
      list,
      el('p', 'Each code works once, in place of a code from your phone.'),
      button('I have saved them', 'button', async () => show(await request('/api/me'))),
    );
  };

  const showSetup = ({ secret, otpauthUrl }) => {
    const form = el('form');
    const link = el('a', 'Open in an authenticator app on this device');
    link.href = otpauthUrl;
    const open = el('p');
    open.append(link);
    const key = el('p', 'Setup key: ');
    key.append(el('code', secret.match(/.{1,4}/g).join(' ')));
    form.append(el('p', 'Add this account to your authenticator app by typing in the setup key.'), key, open);
    const code = field(form, 'Six-digit code from the app', el('input'), 'setupCode', {
      required: true,
      autocomplete: 'one-time-code',
      inputMode: 'numeric',
      maxLength: 10,
    });
    form.append(button('Turn on two-step sign-in', 'button'));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        const { recoveryCodes } = await send('/api/me/two-factor/enable', 'POST', { code: code.value });
        showRecoveryCodes(recoveryCodes);
        message('Two-step sign-in is on.', false, output);
      } catch (error) {
        message(errorText(error), true, output);
      }
    });
    body.replaceChildren(form);
    code.focus();
  };

  const show = (current) => {
    const form = el('form');
    const enabled = current.twoFactorEnabled;
    form.append(
      el(
        'p',
        enabled
          ? `Two-step sign-in is on. You have ${current.recoveryCodesLeft} unused recovery codes. To replace them, turn it off and on again.`
          : 'Ask for a code from an authenticator app as well as your password when you sign in.',
      ),
    );
    const password = field(form, 'Your password', el('input'), 'twoFactorPassword', {
      type: 'password',
      required: true,
      autocomplete: 'current-password',
    });
    const code = enabled
      ? field(form, 'Code from the app, or a recovery code', el('input'), 'twoFactorCode', {
          required: true,
          autocomplete: 'one-time-code',
          maxLength: 40,
        })
      : null;
    form.append(button(enabled ? 'Turn off two-step sign-in' : 'Set up two-step sign-in', null));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        if (enabled) {
          await send('/api/me/two-factor/disable', 'POST', { password: password.value, code: code.value });
          show(await request('/api/me'));
          message('Two-step sign-in is off.', false, output);
        } else {
          output.textContent = '';
          showSetup(await send('/api/me/two-factor/setup', 'POST', { password: password.value }));
        }
      } catch (error) {
        message(errorText(error), true, output);
      }
    });
    body.replaceChildren(form);
  };
  show(user);
}

const CONTACT_STATUS = {
  invited: 'has not accepted yet',
  accepted: 'has accepted',
  requested: 'has asked to take over your published profiles',
  handed_over: 'now looks after your published profiles',
};

function ownContact({ contact, verified }, run) {
  if (!contact) {
    if (!verified) return [el('p', 'Confirm your email address above before naming a legacy contact.')];
    const form = el('form');
    const email = field(form, 'Email address of your legacy contact', el('input'), 'contactEmail', {
      type: 'email',
      required: true,
      maxLength: 254,
    });
    form.append(button('Name this person', null));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      run(
        () => send('/api/me/legacy-contact', 'PUT', { email: email.value }),
        'Saved. They need an account with that address, and have to accept.',
      );
    });
    return [form];
  }
  const nodes = [el('p', `${contact.email} ${CONTACT_STATUS[contact.status]}.`)];
  const actions = el('div', null, 'actions');
  if (contact.status === 'requested') {
    const noticeText =
      contact.ownerNoticeStatus === 'sent' || contact.ownerNoticeStatus === 'manual'
        ? `The 30-day objection period ends ${dateText(contact.readyAt)}.`
        : 'The 30-day objection period starts only after the owner has been notified. A moderator can retry the email or record a manual notice.';
    nodes.push(
      el(
        'p',
        `Their reason: ${contact.requestReason} — ${noticeText} Decline it if you are still here.`,
        'note',
      ),
    );
    actions.append(
      button('Decline this request', 'button', () =>
        run(() => send('/api/me/legacy-contact/decline-request', 'POST'), 'Request declined.'),
      ),
    );
  }
  actions.append(
    button('Remove legacy contact', null, () => {
      if (!window.confirm(`Remove ${contact.email} as your legacy contact?`)) return;
      run(() => send('/api/me/legacy-contact', 'DELETE'), 'Legacy contact removed.');
    }),
  );
  nodes.push(actions);
  return nodes;
}

function roleCard(role, waitingDays, run) {
  const item = el('li', null, 'card');
  const base = `/api/me/legacy-roles/${role.id}`;
  item.append(el('h4', role.ownerEmail));
  if (role.decisionNote) item.append(el('p', `Latest note: ${role.decisionNote}`));
  if (role.status === 'invited') {
    item.append(
      el('p', 'They would like you to be their legacy contact.'),
      button('Accept', 'button', () => run(() => send(`${base}/accept`, 'POST'), 'You are now their legacy contact.')),
    );
  } else if (role.status === 'accepted') {
    const form = el('form');
    const reason = field(form, 'Why are you asking to take over?', el('textarea'), `reason-${role.id}`, {
      required: true,
      maxLength: 1000,
    });
    form.append(
      el('small', `They are emailed and have ${waitingDays} days to decline. A moderator then checks your request.`),
      button('Ask to take over', null),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      run(() => send(`${base}/request`, 'POST', { reason: reason.value }), 'Request sent.');
    });
    item.append(form);
  } else if (role.status === 'requested') {
    item.append(
      el(
        'p',
        role.readyAt
          ? `You have asked to take over. A moderator can decide from ${dateText(role.readyAt)}.`
          : 'You have asked to take over. The 30-day waiting period starts after the owner has been notified.',
      ),
    );
  } else {
    item.append(el('p', 'You can unpublish or delete these profiles. You cannot read drafts or publish anything.'));
    const list = el('ul');
    for (const profile of role.profiles) {
      const name = profile.published ? profile.name : `Unpublished profile #${profile.id}`;
      const entry = el('li', name);
      const act = (verb, path, method, done) =>
        button(`${verb} ${name}`, verb === 'Delete' ? 'button danger' : null, () => {
          if (!window.confirm(`${verb} ${name}?${verb === 'Delete' ? ' This cannot be undone.' : ''}`)) return;
          run(
            () => send(`${base}/profiles/${profile.id}${path}`, method, { profileIdentity: profile.identity }),
            done,
          );
        });
      const actions = el('div', null, 'actions');
      if (profile.published) actions.append(act('Unpublish', '/unpublish', 'POST', 'Profile unpublished.'));
      actions.append(act('Delete', '', 'DELETE', 'Profile deleted.'));
      entry.append(actions);
      list.append(entry);
    }
    item.append(role.profiles.length ? list : el('p', 'There are no profiles.'));
  }
  item.append(
    button(role.status === 'invited' ? 'Say no' : 'Stop being their legacy contact', null, () => {
      if (!window.confirm(`Stop being the legacy contact for ${role.ownerEmail}?`)) return;
      run(() => send(base, 'DELETE'), 'You are no longer their legacy contact.');
    }),
  );
  return item;
}

async function initLegacyContact(section) {
  const redraw = async () => {
    const data = await request('/api/me/legacy-contact');
    section.querySelector('[data-body]').replaceChildren(...ownContact(data, run));
    const roles = section.querySelector('[data-roles]');
    roles.replaceChildren();
    if (data.roles.length) {
      const list = el('ul', null, 'card-list');
      list.append(...data.roles.map((role) => roleCard(role, data.waitingDays, run)));
      roles.append(el('h3', 'People who chose you'), list);
    }
  };
  const run = runner(section, redraw);
  try {
    await redraw();
  } catch (error) {
    message(errorText(error), true, section.querySelector('[data-form-message]'));
  }
}

export function initAccountFeatures(page, user) {
  initEmail(page.querySelector('[data-email]'), user);
  initTwoFactor(page.querySelector('[data-two-factor]'), user);
  initLegacyContact(page.querySelector('[data-legacy-contact]'));
}
