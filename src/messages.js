export const DEFAULT_MESSAGES = {
  onDeckSolo: "Hi {name}, you're on deck for your session, about {wait} away. Stay close!",
  onDeckPair: "Hi {name}, you're on deck, about {wait} away. Keep your partner close!",
  headUpSolo: "{name}, you're next! Head to the top of the stairs now. Your session starts in about 7 minutes.",
  headUpPair: "{name}, you're next! Find your partner and head to the top of the stairs now. Your session starts in about 7 minutes.",
  break: 'Our reader is taking a short break, back in about {minutes} minutes. Your spot is saved.',
  promoted: "{name}, you're in! Your session: about {time}.",
  full: 'The list and waitlist are full for tonight. Thanks for your interest!',
  unserved: "Sorry we couldn't fit you in tonight.",
  welcome: "You're in line! Keep this page open with your volume up — we'll alert you here when it's your turn.",
  closed: 'Signups are closed for tonight. Thanks for coming!',
};

export const MESSAGE_LABELS = {
  onDeckSolo: 'On deck (one person)',
  onDeckPair: 'On deck (pair)',
  headUpSolo: 'Head up now (one person)',
  headUpPair: 'Head up now (pair)',
  break: 'Reader on a break',
  promoted: 'Moved up from the waitlist',
  full: 'List and waitlist full',
  unserved: "Waitlist didn't get a session (at close)",
  welcome: 'Welcome screen',
  closed: 'Signups closed',
};

export const MAX_MESSAGE_LENGTH = 400;

/** Fill {name} {minutes} {wait} {time}; unknown placeholders are left alone. */
export function renderMsg(template, vars = {}) {
  return String(template)
    .replace(/\{(name|minutes|wait|time)\}/g, (m, k) => (vars[k] != null && vars[k] !== '' ? String(vars[k]) : m))
    .replace(/\b1 minutes\b/g, '1 minute');
}

/** Alerts that go to one guest must always carry their name, even if the host edited the text and dropped {name}. */
export function withName(template) {
  const t = String(template);
  if (/\{name\}/.test(t)) return t;
  const greet = t.match(/^\s*(hi|hey|hello)\b\s*,?\s*/i);
  if (greet) return `${greet[1]} {name}, ${t.slice(greet[0].length)}`;
  const body = /^[A-Z][a-z']/.test(t) ? t[0].toLowerCase() + t.slice(1) : t;
  return `{name}, ${body}`;
}
