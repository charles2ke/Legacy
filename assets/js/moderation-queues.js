// Moderation page: reports about published profiles, and handover requests.

import { dateText, errorText, message, request, send } from './client.js';
import { el, renderProfileParts } from './profile-view.js';
import { REPORT_REASONS } from './report.js';

function noteField(card, id, labelText, maxLength) {
  const label = el('label', labelText);
  label.htmlFor = id;
  const note = el('textarea');
  note.id = id;
  note.maxLength = maxLength;
  card.append(label, note);
  return note;
}

function decisionButton(text, about, className, disabled, onClick) {
  const button = el('button', text, className);
  button.type = 'button';
  button.disabled = disabled;
  button.append(el('span', ` (${about})`, 'visually-hidden'));
  button.addEventListener('click', onClick);
  return button;
}

/** Loads a queue into its section, and again after each decision. */
async function initQueue(section, { url, key, empty, card }) {
  const container = section.querySelector('[data-body]');
  const output = section.querySelector('[data-form-message]');
  const load = async (notice) => {
    try {
      const body = await request(url);
      container.replaceChildren(
        ...(body[key].length ? body[key].map((item) => card(item, decide)) : [el('p', empty)]),
      );
      if (body.pagination.pages > 1) {
        container.append(el('p', `Showing the oldest ${body[key].length} of ${body.pagination.total}.`, 'status'));
      }
      if (notice) message(notice, false, output);
    } catch (error) {
      container.replaceChildren();
      message(errorText(error), true, output);
    }
  };
  const decide = async (path, data, notice) => {
    try {
      await send(path, 'POST', data);
      await load(notice);
    } catch (error) {
      message(errorText(error), true, output);
    }
  };
  await load();
}

function reportCard(report, decide) {
  const card = el('article', null, 'moderation-card');
  const name = report.profile?.name || `profile #${report.profileId}`;
  const heading = el('h3', `Report ${report.id} about ${name}`);
  heading.id = `report-${report.id}`;
  card.setAttribute('aria-labelledby', heading.id);
  card.append(
    heading,
    el('p', `${REPORT_REASONS[report.reason]} · received ${dateText(report.createdAt)}`, 'review-facts'),
    el('blockquote', report.details, 'report-details'),
    el('p', `Reply address: ${report.reporterEmail || 'none given'}`),
  );
  if (!report.profile) card.append(el('p', 'This profile is no longer published.', 'note'));
  else if (report.changedSinceReport) {
    card.append(el('p', 'A newer version has been published since this report.', 'note'));
  }
  if (report.profile) {
    const details = el('details');
    const view = el('div', null, 'profile-preview');
    view.append(...renderProfileParts(report.profile, { headingLevel: 4, deferImages: true }));
    details.append(el('summary', 'Published version'), view);
    card.append(details);
  }
  const note = noteField(
    card,
    `report-note-${report.id}`,
    'Explanation for the owner (required to unpublish; never published)',
    2000,
  );
  const actions = el('div', null, 'actions');
  const path = `/api/moderation/reports/${report.id}/resolve`;
  actions.append(
    decisionButton('Unpublish profile', heading.textContent, 'button danger', !report.profile, () =>
      decide(
        path,
        { action: 'unpublish', revisionId: report.publishedRevisionId, note: note.value },
        `Unpublished ${name}. It needs new consent and a new review to return.`,
      ),
    ),
    decisionButton('Dismiss report', heading.textContent, null, false, () =>
      decide(path, { action: 'dismiss' }, 'Report dismissed.'),
    ),
  );
  card.append(actions);
  return card;
}

function handoverCard(handover, decide) {
  const card = el('article', null, 'moderation-card');
  const heading = el('h3', `Handover request ${handover.id}`);
  heading.id = `handover-${handover.id}`;
  card.setAttribute('aria-labelledby', heading.id);
  const early = Date.now() < Date.parse(handover.readyAt);
  card.append(
    heading,
    el('p', `${handover.contactEmail} asks to look after the profiles of ${handover.ownerEmail}.`),
    el('blockquote', handover.reason, 'report-details'),
    el(
      'p',
      `Asked ${dateText(handover.requestedAt)}. The owner can object until ${dateText(handover.readyAt)}${early ? ', so this cannot be approved yet' : ''}.`,
      'review-facts',
    ),
  );
  const note = noteField(card, `handover-note-${handover.id}`, 'How you checked this (required; the contact can read it)', 1000);
  const actions = el('div', null, 'actions');
  const decision = (value, notice) => () =>
    decide(
      `/api/moderation/handovers/${handover.id}/decision`,
      { decision: value, requestedAt: handover.requestedAt, note: note.value },
      notice,
    );
  actions.append(
    decisionButton('Approve handover', heading.textContent, 'button', early, decision('approved', 'Handover approved.')),
    decisionButton('Refuse handover', heading.textContent, null, false, decision('refused', 'Handover refused.')),
  );
  card.append(actions);
  return card;
}

export function initReports(section) {
  return initQueue(section, {
    url: '/api/moderation/reports',
    key: 'reports',
    empty: 'There are no open reports.',
    card: reportCard,
  });
}

export function initHandovers(section) {
  return initQueue(section, {
    url: '/api/moderation/handovers',
    key: 'handovers',
    empty: 'There are no handover requests.',
    card: handoverCard,
  });
}
