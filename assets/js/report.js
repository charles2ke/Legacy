// The report form on a public profile. Loaded only where there is a server.

import { errorText, message, send } from './client.js';
import { el } from './profile-view.js';

export const REPORT_REASONS = {
  consent: 'Published without permission',
  privacy: 'Shows private information',
  harmful: 'Harmful or abusive',
  inaccurate: 'Untrue, or pretends to be someone',
  copyright: 'Uses work without permission',
  other: 'Something else',
};

export function reportForm(slug) {
  const details = el('details', null, 'report');
  const form = el('form');
  const output = el('p');
  output.tabIndex = -1;
  output.setAttribute('role', 'alert');

  const field = (labelText, control, id) => {
    const label = el('label', labelText);
    label.htmlFor = id;
    control.id = id;
    form.append(label, control);
    return control;
  };
  form.append(el('p', 'A moderator reads every report and can take the profile down. The owner is not told who reported it.'));
  const reason = field('What is wrong?', el('select'), 'reportReason');
  for (const [value, text] of Object.entries(REPORT_REASONS)) {
    const option = el('option', text);
    option.value = value;
    reason.append(option);
  }
  const text = field('Details (please leave out sensitive evidence)', el('textarea'), 'reportDetails');
  text.required = true;
  text.maxLength = 2000;
  const email = field('Your email, if a moderator may reply (optional)', el('input'), 'reportEmail');
  email.type = 'email';
  email.maxLength = 254;
  email.autocomplete = 'email';
  const actions = el('div', null, 'actions');
  const submit = el('button', 'Send report', 'button');
  submit.type = 'submit';
  actions.append(submit);
  form.append(actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const result = await send(`/api/profiles/${encodeURIComponent(slug)}/report`, 'POST', {
        reason: reason.value,
        details: text.value,
        email: email.value,
      });
      form.hidden = true;
      message(result.message, false, output);
    } catch (error) {
      message(errorText(error), true, output);
    }
  });
  details.append(el('summary', 'Report this profile'), form, output);
  return details;
}
