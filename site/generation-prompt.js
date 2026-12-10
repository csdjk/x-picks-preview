export function originalPrompt(entry) {
  const prompt = entry?.generation_prompt;
  if (!prompt || typeof prompt.text !== 'string' || !prompt.text.trim()
      || typeof prompt.author !== 'string' || !/^\w{1,15}$/.test(prompt.author)) return null;
  try {
    const source = new URL(prompt.source_url);
    if (source.protocol !== 'https:' || !['x.com','twitter.com'].includes(source.hostname)
        || !/^\/\w{1,15}\/status\/\d+\/?$/.test(source.pathname)
        || source.username || source.password || source.hash || source.search) return null;
    return {...prompt, source_url:source.href};
  } catch { return null; }
}
export function mountGenerationPrompt(container, entry, {copy, inform}) {
  const prompt = originalPrompt(entry);
  container.replaceChildren();
  container.hidden = !prompt;
  if (!prompt) return;
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = '原始提示词';
  const text = document.createElement('pre');
  text.className = 'generation-prompt-text';
  text.textContent = prompt.text;
  text.tabIndex = 0;
  text.setAttribute('aria-label', '作者原始提示词，保留原文');
  if (prompt.language && prompt.language !== 'und') text.lang = prompt.language;
  details.append(summary,text);
  const tools = document.createElement('div');
  tools.className = 'generation-prompt-tools';
  const source = document.createElement('a');
  source.href = prompt.source_url;
  source.target = '_blank';
  source.rel = 'noopener noreferrer';
  source.textContent = '@' + prompt.author + ' ↗';
  source.title = '查看作者原始提示词';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary copy-prompt';
  button.textContent = '复制提示词';
  let pending = false, reset;
  button.addEventListener('click', async () => {
    if (pending) return;
    pending = true;
    button.setAttribute('aria-busy','true');
    try {
      const copied = await copy(prompt.text);
      if (!button.isConnected) return;
      if (copied) {
        clearTimeout(reset);
        button.textContent = '已复制';
        button.dataset.done = 'true';
        button.setAttribute('aria-label','已复制原始提示词，再次复制');
        reset = setTimeout(() => {
          button.textContent = '复制提示词';
          delete button.dataset.done;
          button.removeAttribute('aria-label');
        },1900);
      } else {
        details.open = true;
        text.focus({preventScroll:true});
        inform('无法访问剪贴板，可选中原始提示词复制。');
      }
    } catch {
      details.open = true;
      inform('复制未完成，可选中原始提示词复制。');
    } finally { pending = false; button.removeAttribute('aria-busy'); }
  });
  tools.append(source,button);
  container.append(details,tools);
}
