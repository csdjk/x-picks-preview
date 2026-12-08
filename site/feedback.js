const ledger = 'https://github.com/csdjk/x-picks-feedback/issues/new';
const marker = '<!-- x-picks-feedback:v1 ';

export function feedbackURL(entry, date, value) {
  const title = (value > 0 ? '喜欢' : '不喜欢') + ' · ' + entry.title;
  const vote = {id: entry.id, value, date, scope: entry.scope, topic: entry.topic};
  const body = marker + JSON.stringify(vote) + ' -->\n\n这条反馈用于调整后续选题。';
  return ledger + '?' + new URLSearchParams({title, body});
}

export function removeURL(entry, date) {
  const marker = '<!-- x-picks-remove:v1 ' + JSON.stringify({id: entry.id, date}) + ' -->';
  const body = marker + '\n\n提交后将从公开选题站移除此项，并在后续批次中排除同一选题。关闭这条记录可撤销移除。';
  const management = 'https://github.com/csdjk/x-picks-preview/issues/new';
  return management + '?' + new URLSearchParams({title: '移除选题 · ' + entry.title, body});
}
