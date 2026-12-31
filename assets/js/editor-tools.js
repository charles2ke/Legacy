// Editor extras: photo uploads, writing prompts and earlier versions. Each one
// only changes the form, so saving, previewing and consent work as usual.

import { dateText, errorText, message, request, send } from './client.js';
import { el, renderProfileParts } from './profile-view.js';
import { appendAnswer, promptFor } from './prompts.js';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

// Lets the editor notice a change made by a script, as it would typing.
function changed(field) {
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function actionButton(text, onClick) {
  const button = el('button', text);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function initPhotos(form) {
  const container = form.querySelector('[data-photos]');
  const file = form.querySelector('#photoFile');
  const upload = form.querySelector('[data-upload]');
  const notify = (text, error) => message(text, error, form.querySelector('[data-photo-message]'));

  const choose = (src) => {
    // The description belongs to the picture, so a different one needs its own.
    if (form.elements.imageSrc.value !== src) form.elements.imageAlt.value = '';
    form.elements.imageSrc.value = src;
    changed(form.elements.imageSrc);
  };

  const refresh = async () => {
    const { media } = await request('/api/me/media');
    container.replaceChildren();
    if (!media.length) return;
    const list = el('ul', null, 'photo-list');
    media.forEach((photo, index) => {
      const item = el('li');
      const name = `photo ${index + 1}`;
      const image = el('img');
      image.src = photo.src;
      image.alt = `Your uploaded ${name}, added ${dateText(photo.createdAt)}`;
      image.loading = 'lazy';
      item.append(
        image,
        actionButton(`Use ${name}`, () => {
          choose(photo.src);
          form.elements.imageAlt.focus();
        }),
      );
      if (photo.inUse) {
        item.append(el('small', 'Used by a saved version'));
      } else {
        item.append(
          actionButton(`Delete ${name}`, async () => {
            if (!window.confirm(`Delete ${name}? This cannot be undone.`)) return;
            try {
              await send(`/api/me/media/${photo.id}`, 'DELETE');
              if (form.elements.imageSrc.value === photo.src) choose('');
              await refresh();
              notify('Photo deleted.');
            } catch (error) {
              notify(errorText(error), true);
            }
          }),
        );
      }
      list.append(item);
    });
    container.append(el('p', 'Photos you have uploaded'), list);
  };

  upload.addEventListener('click', async () => {
    const [picked] = file.files;
    if (!picked) return notify('Choose a photo first.', true);
    if (picked.size > MAX_PHOTO_BYTES) return notify('Photos can be up to 5 MB.', true);
    upload.disabled = true;
    try {
      const { src } = await request('/api/me/media', {
        method: 'POST',
        headers: { 'content-type': picked.type || 'application/octet-stream' },
        body: picked,
      });
      file.value = '';
      choose(src);
      await refresh();
      notify('Photo uploaded. Describe it below, then save your draft.');
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      upload.disabled = false;
    }
  });
  refresh().catch((error) => notify(errorText(error), true));
  return refresh;
}

function initPrompts(form, user) {
  const panel = document.querySelector('[data-prompts]');
  const answer = panel.querySelector('#promptAnswer');
  const question = panel.querySelector('[data-prompt-question]');
  const notify = (text, error) => message(text, error, panel.querySelector('[data-prompt-message]'));
  let skip = 0;
  const show = (enabled) => {
    panel.hidden = false;
    panel.querySelector('[data-prompts-on]').hidden = !enabled;
    panel.querySelector('[data-prompts-off]').hidden = enabled;
    question.textContent = promptFor(Date.now(), skip);
  };
  const setting = (enabled) => async () => {
    try {
      await send('/api/me/settings', 'PUT', { promptsEnabled: enabled });
      show(enabled);
      notify(enabled ? 'Writing prompts are on.' : 'Writing prompts are off.');
    } catch (error) {
      notify(errorText(error), true);
    }
  };
  panel.querySelector('[data-prompts-enable]').addEventListener('click', setting(true));
  panel.querySelector('[data-prompts-disable]').addEventListener('click', setting(false));
  panel.querySelector('[data-prompt-next]').addEventListener('click', () => {
    skip += 1;
    show(true);
  });
  panel.querySelector('[data-prompt-add]').addEventListener('click', () => {
    if (!answer.value.trim()) return notify('Write an answer first.', true);
    const select = panel.querySelector('#promptTarget');
    const target = form.elements[select.value];
    const text = appendAnswer(target.value, question.textContent, answer.value, target.maxLength);
    if (text === null) return notify('There is not enough room left there for this answer.', true);
    target.value = text;
    changed(target);
    answer.value = '';
    skip += 1;
    show(true);
    notify(`Added to “${select.selectedOptions[0].textContent}”. Save your draft to keep it.`);
  });
  show(user.promptsEnabled);
  return () => answer.value.trim() !== '';
}

function initVersions({ hasUnsavedChanges, restore }, form) {
  const panel = document.querySelector('[data-versions]');
  const container = panel.querySelector('[data-version-list]');
  const notify = (text, error) => message(text, error, panel.querySelector('[data-version-message]'));

  const versionItem = (id, revision) => {
    const item = el('li', null, 'card');
    const when = dateText(revision.createdAt);
    const labels = [
      revision.isDraft && 'Current draft',
      revision.isPublished && 'Published now',
      revision.wasApproved && !revision.isPublished && 'Approved earlier',
    ].filter(Boolean);
    const view = el('div');
    const read = () => request(`/api/me/profiles/${id}/revisions/${revision.id}`);
    const toggle = actionButton('', async () => {
      try {
        if (view.childElementCount) {
          view.replaceChildren();
        } else {
          const { profile } = await read();
          const preview = el('div', null, 'profile-preview');
          preview.append(...renderProfileParts(profile, { headingLevel: 4 }));
          view.replaceChildren(preview);
        }
        const open = view.childElementCount > 0;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.firstChild.data = open ? 'Hide' : 'View';
      } catch (error) {
        notify(errorText(error), true);
      }
    });
    toggle.setAttribute('aria-expanded', 'false');
    toggle.append('View', el('span', ` version ${revision.id}`, 'visually-hidden'));
    const load = actionButton('Load into editor', async () => {
      if (hasUnsavedChanges() && !window.confirm('Replace your unsaved changes with this version?')) return;
      try {
        const { profile } = await read();
        restore(profile);
        changed(form.elements.name);
        notify(`Loaded the version from ${when} into the form. Save or preview it when you are ready.`);
      } catch (error) {
        notify(errorText(error), true);
      }
    });
    load.append(el('span', ` version ${revision.id}`, 'visually-hidden'));
    const actions = el('div', null, 'actions');
    actions.append(toggle, load);
    item.append(el('h3', when), ...(labels.length ? [el('p', labels.join(' · '))] : []), actions, view);
    return item;
  };

  const load = async (id, page = 1) => {
    if (!id) return;
    panel.hidden = false;
    try {
      const { revisions, pagination } = await request(`/api/me/profiles/${id}/revisions?page=${page}`);
      const list = page === 1 ? el('ul', null, 'version-list') : container.querySelector('ul');
      list.append(...revisions.map((revision) => versionItem(id, revision)));
      container.replaceChildren(list);
      if (page < pagination.pages) {
        container.append(actionButton('Show older versions', () => load(id, page + 1)));
      }
    } catch (error) {
      notify(errorText(error), true);
    }
  };
  return load;
}

export function initEditorTools(form, options) {
  const refreshPhotos = initPhotos(form);
  const hasUnsavedAnswer = initPrompts(form, options.user);
  const loadVersions = initVersions(options, form);
  return {
    hasUnsavedAnswer,
    // Runs after each save, which also changes which photos are in use.
    showVersions(id) {
      loadVersions(id);
      refreshPhotos().catch(() => {});
    },
  };
}
