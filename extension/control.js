let queue = [];
let stopped = false;
let running = false;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const NEW_SITE_ORIGINS = {
  elsevier: ['https://www.sciencedirect.com/*', 'https://sciencedirect.com/*',
             'https://linkinghub.elsevier.com/*'],
  oup: ['https://academic.oup.com/*'],
  nature: ['https://www.nature.com/*'],
  wiley: ['https://onlinelibrary.wiley.com/*',
          'https://*.onlinelibrary.wiley.com/*'],
};

function log(message) {
  $('log').textContent += message + '\n';
  $('log').scrollTop = $('log').scrollHeight;
  console.log(message);
}

function status(message) {
  $('status').textContent = message;
}

async function savedResults() {
  return (await chrome.storage.local.get('results')).results || {};
}

async function saveResults(results) {
  await chrome.storage.local.set({results});
}

function waitForLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('页面加载超时'));
    }, timeoutMs);
    function done() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    function listener(id, change) {
      if (id === tabId && change.status === 'complete') done();
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') done();
    }).catch(reject);
  });
}

// This function executes inside the article tab and therefore uses that tab's
// existing cookies and access. It does not send article text to another site.
async function extractInArticleTab(expectedKind) {
  const wordCount = text =>
    (text.match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) || []).length;

  function extract(root) {
    if (!root) return null;
    const blocks = [];
    let paragraphs = 0;
    for (const node of root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,figcaption,tr')) {
      if (node.closest('script,style,noscript,nav,footer,aside')) continue;
      if (node.tagName === 'TR' && node.querySelector('p')) continue;
      const value = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!value) continue;
      if (/^H[1-6]$/.test(node.tagName) &&
          /^(references|reference|bibliography|literature cited)$/i.test(value)) break;
      if (node.tagName === 'P' && value.length >= 25) paragraphs++;
      blocks.push(value);
    }
    const text = blocks.join('\n\n');
    const words = wordCount(text);
    return paragraphs >= 6 && words >= 650 ? {text, paragraphs, words} : null;
  }

  function extractAbstract() {
    const candidates = [];
    const add = (value, source) => {
      const text = String(value || '').replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ').replace(/^abstract\s*[:：]?\s*/i, '').trim();
      const words = wordCount(text);
      if (words >= 20 && words <= 1200 &&
          !/^(sign in|log in|purchase|subscribe|access through)/i.test(text)) {
        candidates.push({text, words, source});
      }
    };
    for (const name of ['citation_abstract', 'dc.description', 'DCTERMS.abstract']) {
      for (const node of document.querySelectorAll('meta[name],meta[property]')) {
        const key = (node.getAttribute('name') || node.getAttribute('property') || '').toLowerCase();
        if (key === name.toLowerCase()) add(node.content, location.href + '#metadata-' + name);
      }
    }
    for (const selector of ['#abstract', 'section.abstract', '.abstract-section',
                            '[data-testid="abstract"]', '[itemprop="abstract"]',
                            'section[aria-labelledby*="abstract" i]',
                            '[class*="abstract" i]', '[id*="abstract" i]']) {
      for (const node of document.querySelectorAll(selector)) {
        add(node.innerText || node.textContent, location.href + '#abstract');
      }
    }
    // Some publisher pages show an Abstract heading without an abstract-named wrapper.
    for (const heading of document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')) {
      if (!/^abstract\s*[:：]?$/i.test((heading.innerText || heading.textContent || '').trim())) continue;
      for (const node of [heading.nextElementSibling,
                          heading.parentElement?.nextElementSibling,
                          heading.parentElement,
                          heading.parentElement?.parentElement]) {
        if (node) add(node.innerText || node.textContent, location.href + '#abstract-heading');
      }
    }
    // Last resort for layouts whose visible Abstract block has no stable selector.
    const lines = (document.body?.innerText || '').split(/\n+/).map(line => line.trim());
    for (let index = 0; index < lines.length; index++) {
      if (!/^abstract\s*[:：]?$/i.test(lines[index])) continue;
      const excerpt = [];
      for (const line of lines.slice(index + 1)) {
        if (/^(references|keywords?|introduction|materials? and methods?|methods?|results?|discussion|conclusions?|acknowledg(?:e)?ments?|cited by|related articles?)\s*[:：]?$/i.test(line)) break;
        excerpt.push(line);
        if (wordCount(excerpt.join(' ')) > 1200) break;
      }
      add(excerpt.join(' '), location.href + '#visible-abstract');
    }
    return candidates[0] || null;
  }

  const bodyText = document.body?.innerText?.slice(0, 4000).toLowerCase() || '';
  if (/access denied|your ip (address )?(has been )?blocked/.test(bodyText)) {
    return {status: 'access_denied', error: '网页明确显示访问被拒绝', url: location.href};
  }
  if (/checking your browser|captcha|verify you are human|are you a robot|confirm you are a human/.test(bodyText)) {
    return {status: 'verification_required', error: '网页要求人工验证；不能据此判定 IP 已被封禁', url: location.href};
  }

  const hostname = location.hostname.toLowerCase();
  const wileySite = hostname === 'onlinelibrary.wiley.com' ||
    hostname.endsWith('.onlinelibrary.wiley.com');
  const candidates = [];
  if (expectedKind === 'ijsem' &&
      (hostname === 'microbiologyresearch.org' || hostname === 'www.microbiologyresearch.org')) {
    const resources = performance.getEntriesByType('resource')
      .map(item => item.name).filter(url => url.includes('/deliver/fulltext/'));
    const embedded = document.documentElement.innerHTML.match(/\/deliver\/fulltext\/[^\s"'<>]+/i)?.[0];
    if (embedded) resources.push(new URL(embedded.replaceAll('&amp;', '&'), location.href).href);
    for (const url of [...new Set(resources)]) {
      const target = new URL(url, location.href);
      if (target.origin !== location.origin || !target.pathname.includes('/deliver/fulltext/')) continue;
      if (/\.(?:pdf|avi|mp4|mov|zip)$/i.test(target.pathname)) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(target.href, {credentials: 'include', signal: controller.signal});
        if (response.status === 401 || response.status === 403 || response.status === 429) {
          continue;
        }
        if (!response.ok) continue;
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (/pdf|video|octet-stream/.test(contentType)) continue;
        const html = await response.text();
        if (!html.trimStart().startsWith('<')) continue;
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const result = extract(doc.body);
        if (result) candidates.push({...result, source: target.href});
      } catch (_) {
        // A rendered full-text container can still be available below.
      } finally {
        clearTimeout(timer);
      }
    }
    for (const node of document.querySelectorAll('[id],[class]')) {
      const hint = `${node.id} ${String(node.className || '')}`;
      if (!/full.?text|article.?body/i.test(hint)) continue;
      const result = extract(node);
      if (result && !/full text loading/i.test(result.text)) {
        candidates.push({...result, source: location.href + '#rendered-fulltext'});
      }
    }
  } else if (expectedKind === 'springer' && hostname === 'link.springer.com') {
    // Springer renders subscriber HTML inside its main article section. An
    // abstract-only preview is rejected by the paragraph/word checks.
    for (const selector of ['.main-content', '.c-article-body', 'main article', 'article']) {
      const result = extract(document.querySelector(selector));
      if (result) candidates.push({...result, source: location.href});
    }
  } else if (expectedKind === 'pmc' && hostname === 'pmc.ncbi.nlm.nih.gov') {
    for (const selector of ['#main-content', '.article', 'main article', 'article']) {
      const result = extract(document.querySelector(selector));
      if (result) candidates.push({...result, source: location.href});
    }
  } else if (['elsevier', 'oup', 'nature', 'wiley'].includes(expectedKind) &&
             (['www.sciencedirect.com', 'sciencedirect.com', 'linkinghub.elsevier.com',
               'academic.oup.com', 'www.nature.com',
               'link.springer.com'].includes(hostname) || wileySite)) {
    // A DOI can redirect to a different publisher after a journal transfer.
    const siteKind = ['www.sciencedirect.com', 'sciencedirect.com', 'linkinghub.elsevier.com'].includes(hostname)
      ? 'elsevier' : hostname === 'academic.oup.com' ? 'oup'
      : hostname === 'www.nature.com' ? 'nature'
      : wileySite ? 'wiley' : 'springer';
    const selectors = {
      elsevier: ['#body', '#article-body', '.article-body', '.article-content', 'main article', 'article'],
      oup: ['.article-body', '.widget-ArticleFulltext', '.article-content', '#ContentTab', 'main article', 'article'],
      nature: ['.c-article-body', '.c-article-section__content', 'main article', 'article'],
      wiley: ['.article__body', '.article-section__content', '.article-body', '.article__content', 'main article', 'article'],
      springer: ['.main-content', '.c-article-body', 'main article', 'article'],
    };
    for (const selector of selectors[siteKind]) {
      const result = extract(document.querySelector(selector));
      if (!result) continue;
      // Reject a long landing page or abstract with no article sections.
      if (!/\b(introduction|materials? and methods?|methodology|results?|discussion|conclusions?|description of|taxonomic notes?)\b/i.test(result.text)) {
        continue;
      }
      candidates.push({...result, source: location.href});
    }
  } else {
    const abstract = extractAbstract();
    return abstract
      ? {status: 'no_fulltext', abstract, error: `尚未配置此网站的正文提取规则：${hostname}`, url: location.href}
      : {status: 'unsupported', error: `尚未配置此网站：${hostname}`, url: location.href};
  }

  candidates.sort((a, b) => b.words - a.words);
  if (!candidates.length) {
    const abstract = extractAbstract();
    return {status: 'no_fulltext', abstract,
            title: document.querySelector('meta[name="citation_title"]')?.content ||
                   document.querySelector('h1')?.textContent?.trim() || '',
            error: abstract ? '未获取正文，已找到摘要' : '网页未找到可保存的正文或摘要',
            url: location.href};
  }
  const best = candidates[0];
  const title = document.querySelector('meta[name="citation_title"]')?.content ||
    document.querySelector('h1')?.textContent?.trim() || '';
  return {status: 'fulltext', title, text: best.text, words: best.words,
          paragraphs: best.paragraphs, source: best.source, url: location.href};
}

async function downloadText(filename, contents) {
  const url = URL.createObjectURL(new Blob([contents], {type: 'text/plain;charset=utf-8'}));
  try {
    const id = await chrome.downloads.download({url, filename, conflictAction: 'overwrite', saveAs: false});
    if (!id) throw new Error('Chrome 未创建下载任务');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        chrome.downloads.onChanged.removeListener(listener);
        reject(new Error('下载等待超时'));
      }, 30000);
      function listener(delta) {
        if (delta.id !== id || !delta.state) return;
        if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
          clearTimeout(timer);
          chrome.downloads.onChanged.removeListener(listener);
          if (delta.state.current === 'complete') resolve();
          else reject(new Error(delta.error?.current || '下载中断'));
        }
      }
      chrome.downloads.onChanged.addListener(listener);
      chrome.downloads.search({id}).then(items => {
        if (items[0]?.state === 'complete') {
          clearTimeout(timer);
          chrome.downloads.onChanged.removeListener(listener);
          resolve();
        }
      });
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function processArticle(item, controlTabId) {
  if (item.cached_text) {
    return {status: 'cached_local', filename: item.cached_text,
            source: 'existing local fulltext_text corpus'};
  }
  if (item.kind === 'other' || item.kind === 'book') {
    return {status: 'unsupported', error: item.kind === 'book'
      ? '整本书 DOI，当前只提取期刊论文网页正文' : '尚未配置该出版社的正文提取规则'};
  }
  const tab = await chrome.tabs.create({url: item.url, active: true});
  let keepOpen = false;
  try {
    // Some publisher pages keep loading ads or metrics after the article body is ready.
    await waitForLoad(tab.id).catch(error => {
      if (!String(error).includes('页面加载超时')) throw error;
    });
    await sleep(1200);
    const fulltextDeadline = Date.now() + 40000;
    let result;
    let abstractCandidate = null;
    do {
      const script = await Promise.race([
        chrome.scripting.executeScript({target: {tabId: tab.id}, func: extractInArticleTab,
                                       args: [item.kind]}),
        sleep(60000).then(() => {throw new Error('正文提取超时');}),
      ]);
      result = script?.[0]?.result;
      if (result?.abstract) abstractCandidate = result.abstract;
      if (!result || result.status !== 'no_fulltext' || Date.now() >= fulltextDeadline) break;
      await sleep(2000);
    } while (true);
    if (!result) throw new Error('页面没有返回提取结果');
    if (result.status === 'no_fulltext' && !result.abstract) result.abstract = abstractCandidate;
    if (['verification_required', 'access_denied'].includes(result.status)) keepOpen = true;
    if (result.status === 'no_fulltext' && result.abstract) {
      const safeDoi = item.doi.replaceAll('/', '__').replace(/[<>:"\\|?*]/g, '_').slice(0, 180);
      const filename = `DOIFulltextTXT/abstracts/${safeDoi}.txt`;
      const contents = `${result.title || item.title || item.doi}\nDOI: ${item.doi}\n内容类型: 摘要（未获取全文）\n来源: ${result.abstract.source}\n\n${result.abstract.text}\n`;
      await downloadText(filename, contents);
      return {status: 'abstract_only', content_type: 'abstract', words: result.abstract.words,
              source: result.abstract.source, filename, error: result.error};
    }
    if (result.status !== 'fulltext') return result;
    const safeDoi = item.doi.replaceAll('/', '__').replace(/[<>:"\\|?*]/g, '_').slice(0, 180);
    const filename = `DOIFulltextTXT/${safeDoi}.txt`;
    const contents = `${result.title || item.title || item.doi}\nDOI: ${item.doi}\n内容类型: 正文\n来源: ${result.source}\n\n${result.text}\n`;
    await downloadText(filename, contents);
    return {status: 'downloaded', content_type: 'fulltext', words: result.words, paragraphs: result.paragraphs,
            source: result.source, filename};
  } finally {
    if (!keepOpen) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      await chrome.tabs.update(controlTabId, {active: true}).catch(() => {});
    }
  }
}

function csvCell(value) {
  return '"' + String(value ?? '').replaceAll('"', '""') + '"';
}

async function downloadReport() {
  const results = await savedResults();
  const fields = ['doi', 'species', 'strain', 'kind', 'status', 'content_type', 'words',
                  'paragraphs', 'source', 'filename', 'error', 'checked_at'];
  const lines = [fields.map(csvCell).join(',')];
  for (const item of queue) {
    const record = {...item, ...(results[item.doi] ||
      {status: item.cached_text ? 'cached_local' : 'pending', filename: item.cached_text || ''})};
    lines.push(fields.map(field => csvCell(record[field])).join(','));
  }
  const sourceFile = (await chrome.storage.local.get('sourceFile')).sourceFile || 'doi_list';
  const stem = sourceFile.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]/gu, '_').slice(0, 80);
  const reportName = `report_${stem || 'doi_list'}.csv`;
  await downloadText(`DOIFulltextTXT/${reportName}`, '\ufeff' + lines.join('\n') + '\n');
  log(`已下载进度表 ${reportName}`);
}

async function start() {
  if (running) return;
  const origins = [...new Set(queue.flatMap(item => NEW_SITE_ORIGINS[item.kind] || []))];
  if (origins.length) {
    // Chrome requires this call inside the Start button's user gesture.
    let granted;
    try {
      granted = await chrome.permissions.request({origins});
    } catch (error) {
      status(`网站访问权限请求失败：${error}`);
      return;
    }
    if (!granted) {
      status('未授予新出版社网站访问权限；本批尚未开始');
      return;
    }
  }
  running = true;
  stopped = false;
  $('start').disabled = true;
  $('stop').disabled = false;
  $('doiFile').disabled = true;
  const controlTab = await chrome.tabs.getCurrent();
  const results = await savedResults();
  const retryFailures = $('retryFailures').checked;
  let examined = 0;
  try {
    for (let index = 0; index < queue.length; index++) {
      const item = queue[index];
      if (stopped) break;
      const previous = results[item.doi]?.status;
      if (previous && previous !== 'verification_required' &&
          (!retryFailures || ['downloaded', 'cached_local'].includes(previous))) {
        continue;
      }
      examined++;
      status(`正在处理 ${index + 1}/${queue.length}：${item.doi}`);
      log(`正在打开 ${index + 1}/${queue.length}｜${item.doi}｜${item.kind}`);
      try {
        const result = await processArticle(item, controlTab.id);
        results[item.doi] = {...result, checked_at: new Date().toISOString()};
        log(`${result.status} ${index + 1}/${queue.length}｜${item.doi}` +
            (result.words ? `｜${result.words} 词` : '') +
            (result.error ? `｜${result.error}` : ''));
        if (['verification_required', 'access_denied'].includes(result.status)) {
          log(result.status === 'verification_required'
            ? '网站要求人工验证，已暂停。请在保留的论文标签页手动完成验证，再返回本页点击「开始或续跑」。'
            : '网站明确拒绝访问，已暂停。请查看论文标签页。');
          stopped = true;
        }
      } catch (error) {
        results[item.doi] = {status: 'error', error: String(error),
                             checked_at: new Date().toISOString()};
        log(`error ${index + 1}/${queue.length}｜${item.doi}｜${error}`);
        if (/Cannot access contents|permission to access|manifest must request permission/i.test(String(error))) {
          log('Chrome 仍未授予该网站的读取权限；已暂停，请检查扩展详情中的「网站访问权限」。');
          stopped = true;
        }
      }
      await saveResults(results);
      if (examined % 100 === 0) {
        await downloadReport().catch(error => log(`阶段进度表下载失败：${error}`));
      }
    }
  } finally {
    const successes = queue.filter(item =>
      ['downloaded', 'cached_local'].includes(results[item.doi]?.status) || item.cached_text).length;
    const abstracts = queue.filter(item => results[item.doi]?.status === 'abstract_only').length;
    status(`本轮处理 ${examined} 篇｜累计保存正文 ${successes} 篇｜仅摘要 ${abstracts} 篇｜总数 ${queue.length} 篇` + (stopped ? '；已暂停' : ''));
    await downloadReport().catch(error => log(`进度表下载失败：${error}`));
    $('start').disabled = false;
    $('stop').disabled = true;
    $('doiFile').disabled = false;
    running = false;
  }
}

async function showQueue() {
  const results = await savedResults();
  const successes = queue.filter(item =>
    ['downloaded', 'cached_local'].includes(results[item.doi]?.status)).length;
  const abstracts = queue.filter(item => results[item.doi]?.status === 'abstract_only').length;
  status(queue.length
    ? `任务 ${queue.length} 篇｜此前保存正文 ${successes} 篇｜仅摘要 ${abstracts} 篇`
    : '请选择包含 DOI 的表格');
  $('start').disabled = !queue.length;
  $('log').textContent = '';
  if (queue.length) {
    log('本批 DOI（前 30 篇）：');
    queue.slice(0, 30).forEach((item, index) =>
      log(`${index + 1}. ${item.doi} [${item.kind}]`));
    if (queue.length > 30) log(`……其余 ${queue.length - 30} 篇见进度表`);
  }
}

async function init() {
  queue = (await chrome.storage.local.get('queue')).queue || [];
  await showQueue();
  $('doiFile').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    status(`正在读取 ${file.name}…`);
    try {
      const dois = await parseDoiFile(file);
      if (!dois.length) throw new Error('文件中未找到 DOI。请确认单元格包含 10.xxxx/... 格式。');
      queue = dois.map(articleForDoi);
      await chrome.storage.local.set({queue, sourceFile: file.name});
      await showQueue();
      log(`来源文件：${file.name}｜去重 DOI ${dois.length} 个`);
    } catch (error) {
      status(`读取失败：${error}`);
      log(String(error));
    }
  });
  $('start').addEventListener('click', start);
  $('stop').addEventListener('click', () => {stopped = true; log('将在当前篇结束后停止。');});
  $('report').addEventListener('click', () => downloadReport().catch(error => log(String(error))));
}

init().catch(error => status(`初始化失败：${error}`));
