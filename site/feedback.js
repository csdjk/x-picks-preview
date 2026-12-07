const ledger = 'https://github.com/csdjk/x-picks-feedback/issues/new';
const marker = '<!-- x-picks-feedback:v1 ';

export function feedbackURL(entry, date, value) {
  const title = (value > 0 ? '喜欢' : '不喜欢') + ' · ' + entry.title;
  const body = marker + JSON.stringify({id: entry.id, value, date}) + ' -->\n\n这条反馈用于调整后续选题。';
  return ledger + '?' + new URLSearchParams({title, body});
}
