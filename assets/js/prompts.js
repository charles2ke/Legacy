// Questions that help an owner get started. They are only ever shown to the
// owner in the editor, and answers go into the form, never straight to the site.

export const PROMPTS = [
  'What is your earliest memory?',
  'Who looked after you when you were small, and what were they like?',
  'What did home smell and sound like when you were growing up?',
  'What games did you play, and with whom?',
  'Which teacher or older person changed how you saw things?',
  'What was the first thing you were proud of making or doing?',
  'What was your first job, and what did it teach you?',
  'Where have you lived, and which place felt most like yours?',
  'How did you meet someone who became important to you?',
  'What did a friend once do for you that you have never forgotten?',
  'What is a meal you associate with family, and who made it?',
  'Which song, book or film has stayed with you, and why?',
  'What was a hard decision, and how did you make it?',
  'What have you changed your mind about?',
  'What is something you failed at that turned out to matter?',
  'What did you do on an ordinary day that you would like remembered?',
  'What work are you most glad to have done?',
  'What skill could you teach someone in an afternoon?',
  'What historical event do you remember living through?',
  'What has made you laugh the hardest?',
  'Which tradition would you like someone to keep?',
  'What did your parents or elders often say?',
  'What do people misunderstand about you?',
  'What helped you through a difficult time?',
  'What is the best journey you have taken?',
  'What are you grateful for that you did not notice at the time?',
  'What advice would you give yourself at twenty?',
  'What do you hope the people who come after you will do differently?',
];

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The question for a week; `skip` moves on to later ones. */
export function promptFor(now = Date.now(), skip = 0) {
  return PROMPTS[(Math.floor(now / WEEK_MS) + skip) % PROMPTS.length];
}

/**
 * Adds an answer below existing text, under its question. Returns null when
 * the result would not fit, so nothing is ever cut off.
 */
export function appendAnswer(existing, question, answer, maxLength) {
  const text = [existing.trimEnd(), question, answer.trim()].filter(Boolean).join('\n\n');
  return text.length <= maxLength ? text : null;
}
