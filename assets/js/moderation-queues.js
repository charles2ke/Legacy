// Moderation page: reports about published profiles, and handover requests.

import { dateText, errorText, message, request, send } from './client.js';
import { el, renderProfileParts } from './profile-view.js';
import { REPORT_REASONS } from './report.js';

// Matches NOTICE_SEND_LEASE_MS in src/legacy-contacts.js, which browsers cannot import.
const NOTICE_SEND_LEASE_MS = 2 * 60 * 1000;

const NOTICE_STATUS = {
  pending: 'waiting to be sent',
  sending: 'being sent',
  failed: 'sending failed',
  sent: 'sent by email',
  manual: 'recorded by a moderator',
};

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

// Buttons rather than links: the page's ?page= belongs to the profile queue.
function queueNavigation({ page, pages }, label, goTo) {
  const navigation = el('nav', null, 'pagination');
  navigation.setAttribute('aria-label', label);
  const button = (text, target) => {
    const control = el('button', text, 'button');
    control.type = 'button';
    control.append(el('span', ` (${label})`, 'visually-hidden'));
    control.addEventListener('click', () => goTo(target));
    return control;
  };
  if (page > 1) navigation.append(button('← Previous', page - 1));
  navigation.append(el('span', `Page ${page} of ${pages}`));
  if (page < pages) navigation.append(button('Next →', page + 1));
  return navigation;
}

/** Loads a queue page into its section, and again after each decision. */
async function initQueue(section, { url, key, label, empty, card }) {
  const container = section.querySelector('[data-body]');
  const output = section.querySelector('[data-form-message]');
  let currentPage = 1;
  let latest = 0;
  const load = async (page, notice) => {
    const sequence = ++latest;
    try {
      let body = await request(`${url}?page=${page}`);
      // Decisions, here or by another moderator, can remove the page asked for.
      while (!body[key].length && page > Math.max(1, body.pagination.pages)) {
        page = Math.max(1, body.pagination.pages);
        body = await request(`${url}?page=${page}`);
      }
      // A later load has replaced this one.
      if (sequence !== latest) return;
      currentPage = page;
      container.replaceChildren(
        ...(body[key].length ? body[key].map((item) => card(item, decide)) : [el('p', empty)]),
      );
      if (body.pagination.pages > 1) container.append(queueNavigation(body.pagination, label, changePage));
      // The message takes focus, which the replaced buttons would otherwise lose.
      if (notice) message(notice, false, output);
    } catch (error) {
      if (sequence !== latest) return;
      // A failed page change keeps the cards and buttons, so it can be retried.
      if (page === currentPage) container.replaceChildren();
      message(errorText(error), true, output);
    }
  };
  const changePage = (page) => load(page, `Showing page ${page}.`);
  const decide = async (path, data, notice) => {
    try {
      await send(path, 'POST', data);
      await load(currentPage, notice);
    } catch (error) {
      message(errorText(error), true, output);
    }
  };
  await load(currentPage);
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

function ownerNotice(card, heading, handover, decide) {
  const { id, requestedAt, ownerNoticeStatus: status, ownerNoticeAttempts: attempts } = handover;
  const lastAttempt = handover.ownerNoticeLastAttemptAt;
  const stale = status === 'sending' && (!lastAttempt || Date.now() - Date.parse(lastAttempt) >= NOTICE_SEND_LEASE_MS);
  let text = `Owner notice: ${stale ? 'sending did not finish' : NOTICE_STATUS[status]}.`;
  if (attempts) text += ` Email attempts: ${attempts}.`;
  if (lastAttempt) text += ` Last attempt ${dateText(lastAttempt)}.`;
  card.append(el('p', text, 'review-facts'));
  if (status === 'sent' || status === 'manual') return;

  const path = `/api/moderation/handovers/${id}`;
  const note = noteField(card, `handover-notified-${id}`, 'How you notified the owner (required to record it)', 1000);
  const actions = el('div', null, 'actions');
  if (status === 'pending' || status === 'failed' || stale) {
    actions.append(
      decisionButton('Retry owner email', heading, null, false, () =>
        decide(
          `${path}/retry-owner-notice`,
          { requestedAt },
          'Owner email queued. Reload this page later to see whether it was sent.',
        ),
      ),
    );
  }
  actions.append(
    decisionButton('Record owner as notified', heading, null, false, () =>
      decide(`${path}/record-owner-notified`, { requestedAt, note: note.value }, 'Owner notification recorded.'),
    ),
  );
  card.append(actions);
}

function handoverCard(handover, decide) {
  const card = el('article', null, 'moderation-card');
  const heading = el('h3', `Handover request ${handover.id}`);
  heading.id = `handover-${handover.id}`;
  card.setAttribute('aria-labelledby', heading.id);
  // There is no date until the owner has been notified.
  const early = !handover.readyAt || Date.now() < Date.parse(handover.readyAt);
  let waiting = 'The 30-day waiting period has not started because the owner has not been notified, so this cannot be approved yet.';
  if (handover.readyAt) {
    waiting = `The owner can object until ${dateText(handover.readyAt)}${early ? ', so this cannot be approved yet' : ''}.`;
  }
  card.append(
    heading,
    el('p', `${handover.contactEmail} asks to look after the profiles of ${handover.ownerEmail}.`),
    el('blockquote', handover.reason, 'report-details'),
    el('p', `Asked ${dateText(handover.requestedAt)}. ${waiting}`, 'review-facts'),
  );
  ownerNotice(card, heading.textContent, handover, decide);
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
    label: 'Report queue pages',
    empty: 'There are no open reports.',
    card: reportCard,
  });
}

export function initHandovers(section) {
  return initQueue(section, {
    url: '/api/moderation/handovers',
    key: 'handovers',
    label: 'Handover queue pages',
    empty: 'There are no handover requests.',
    card: handoverCard,
  });
}
