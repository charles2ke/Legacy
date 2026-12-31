// Builds the DOM for one profile. The public profile page, the editor preview
// and moderator review all use it, so owners and moderators see exactly what
// would be published. Contributor content is only ever inserted with
// textContent or as attributes on elements created here, so submitted HTML or
// scripts are never executed.

import { isUploadedImageSrc, IMAGE_PATH_PREFIX } from './profile-schema.js';
import { profilePageUrl, safeFamily, safeImage, safeLinks, safeWork, toParagraphs } from './render.js';

export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function heading(level, text) {
  return el(`h${Math.min(Math.max(level, 1), 6)}`, text);
}

function isSameOriginImage(src, baseUrl) {
  try {
    return new URL(src, baseUrl).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

function imageFigure(image, { deferImages, printBase }) {
  const figure = el('figure', null, 'profile-image');
  if (
    printBase &&
    !isUploadedImageSrc(image.src) &&
    !image.src.trim().startsWith(IMAGE_PATH_PREFIX) &&
    !isSameOriginImage(image.src, printBase)
  ) {
    figure.append(el('figcaption', `Picture kept on another site: ${image.alt} (${image.src})`));
    return figure;
  }
  const show = () => {
    const img = el('img');
    img.src = image.src;
    img.alt = image.alt;
    // Printing does not wait for pictures further down the page.
    if (!printBase) img.loading = 'lazy';
    figure.replaceChildren(img);
  };
  if (!deferImages) {
    show();
    return figure;
  }
  // Reviewers choose when their browser contacts the image host.
  const load = el('button', 'Load image');
  load.type = 'button';
  load.addEventListener('click', () => {
    show();
    figure.tabIndex = -1;
    figure.focus();
  });
  figure.append(el('figcaption', `Image not loaded yet. Description: ${image.alt}`), load);
  return figure;
}

/**
 * Returns the elements that display `profile`. `headingLevel` is the level of
 * the name heading, so the profile can sit under another page's headings.
 * `deferImages` waits for a click before loading an outside image. `printBase`
 * is the site's address, given when the result is for paper: links are then
 * written out as text and pictures on other sites are described, not fetched.
 */
export function renderProfileParts(profile, { headingLevel = 1, deferImages = false, printBase = null } = {}) {
  const parts = [];
  const reference = (text, href, rel) => {
    if (printBase) {
      const node = el('span', text);
      node.append(el('span', ` (${new URL(href, printBase)})`, 'print-address'));
      return node;
    }
    const link = el('a', text);
    link.href = href;
    if (rel) link.rel = rel;
    return link;
  };
  const section = (title, node) => {
    const wrapper = el('section', null, 'profile-section');
    wrapper.append(heading(headingLevel + 1, title), node);
    return wrapper;
  };

  const header = el('header', null, 'profile-header');
  header.append(heading(headingLevel, profile.name));
  if (profile.fictional) {
    header.append(el('p', 'Fictional demonstration profile', 'badge'));
  }
  header.append(el('p', profile.introduction, 'lede'));
  parts.push(header);

  const image = safeImage(profile.image);
  if (image) parts.push(imageFigure(image, { deferImages, printBase }));

  const story = el('div');
  for (const paragraph of toParagraphs(profile.story)) story.append(el('p', paragraph));
  parts.push(section('My story', story));

  const autobiography = toParagraphs(profile.autobiography);
  if (autobiography.length > 0) {
    const longForm = el('div');
    for (const paragraph of autobiography) longForm.append(el('p', paragraph));
    parts.push(section('My autobiography', longForm));
  }

  if (Array.isArray(profile.values) && profile.values.length > 0) {
    const list = el('ul');
    for (const value of profile.values) list.append(el('li', value));
    parts.push(section('What I believe', list));
  }

  const work = safeWork(profile.work);
  if (work.length > 0) {
    const list = el('ul', null, 'work-list');
    for (const item of work) {
      const entry = el('li');
      const title = heading(headingLevel + 2);
      if (item.url) {
        title.append(reference(item.title, item.url, 'nofollow ugc'));
      } else {
        title.textContent = item.title;
      }
      entry.append(title);
      if (item.description) entry.append(el('p', item.description));
      list.append(entry);
    }
    parts.push(section('Things I made', list));
  }

  const links = safeLinks(profile.links);
  if (links.length > 0) {
    const list = el('ul', null, 'link-list');
    for (const item of links) {
      const entry = el('li');
      entry.append(reference(item.label, item.url, 'nofollow ugc'));
      list.append(entry);
    }
    parts.push(section('Where to find me', list));
  }

  if (Array.isArray(profile.memories) && profile.memories.length > 0) {
    const list = el('ul');
    for (const memory of profile.memories) list.append(el('li', memory));
    parts.push(section('Memories', list));
  }

  const family = safeFamily(profile.family);
  if (family.length > 0) {
    const list = el('ul', null, 'family-list');
    for (const relation of family) {
      const entry = el('li');
      entry.append(el('span', `${relation.label}: `, 'family-relation'));
      if (relation.href) {
        entry.append(reference(relation.name, relation.href));
      } else {
        entry.append(el('span', relation.name));
      }
      if (relation.note) entry.append(el('p', relation.note));
      list.append(entry);
    }
    parts.push(section('Family', list));
  }

  parts.push(section('What I hope you carry forward', el('p', profile.carryForward)));
  return parts;
}

/** The whole profile laid out for paper, ending with where the copy came from. */
export function renderKeepsakeParts(profile, baseUrl) {
  const colophon = el('footer', null, 'colophon');
  const today = new Date().toLocaleDateString('en', { dateStyle: 'long' });
  colophon.append(
    el('p', `Copied on ${today} from ${new URL(profilePageUrl(profile.slug), baseUrl)}`),
    el('p', 'This is the version that was public on that day. Later changes, or its removal, do not show here.'),
  );
  return [...renderProfileParts(profile, { printBase: baseUrl }), colophon];
}
