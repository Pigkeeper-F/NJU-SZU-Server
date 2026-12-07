'use strict';

const OPENALEX_API = 'https://api.openalex.org/works';
const NCBI_API = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/';
const EPMC_API = 'https://www.ebi.ac.uk/europepmc/webservices/rest/';
const articleId = /^PMC\d{1,12}$/i;

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function decodeInvertedAbstract(idx) {
  if (!idx || typeof idx !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(idx)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 2000) words[pos] = word;
    }
  }
  return words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

function cleanDoi(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '');
}

function normTitle(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

async function fetchJson(url, timeoutMs = 15000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'YanxuWorkbench/1.1 (mailto:research@nju.edu.cn)', 'Accept': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw failure(502, '上游文献接口返回 HTTP ' + res.status);
  return await res.json();
}

function mapOpenAlexWork(w) {
  if (!w || typeof w !== 'object') return null;
  const doi = cleanDoi(w.doi || w.ids?.doi || '');
  const pmcidRaw = String(w.ids?.pmcid || '').replace(/^https?:\/\/.*?(PMC\d+).*$/i, '$1').toUpperCase();
  const fullTextId = articleId.test(pmcidRaw) ? pmcidRaw : '';
  const authors = (w.authorships || []).slice(0, 3).map(a => a?.author?.display_name).filter(Boolean);
  if ((w.authorships || []).length > 3) authors.push('et al.');
  const pdfUrl = w.best_oa_location?.pdf_url || w.primary_location?.pdf_url || (w.open_access?.is_oa ? w.open_access?.oa_url : '') || '';
  const landing = (doi ? 'https://doi.org/' + encodeURIComponent(doi).replace(/%2F/gi, '/') : '')
    || w.primary_location?.landing_page_url || w.id || '';
  const abstract = decodeInvertedAbstract(w.abstract_inverted_index).slice(0, 1200);
  return {
    title: String(w.display_name || w.title || '').replace(/<[^>]+>/g, '').trim(),
    authors: authors.join(', '),
    journal: w.primary_location?.source?.display_name || '',
    year: w.publication_year ? String(w.publication_year) : '',
    citedBy: Number.isFinite(w.cited_by_count) ? w.cited_by_count : null,
    doi,
    url: landing,
    pdfUrl: typeof pdfUrl === 'string' && /^https?:\/\//i.test(pdfUrl) ? pdfUrl : '',
    fullTextId,
    abstract,
    source: 'OpenAlex'
  };
}

async function searchOpenAlex(term) {
  const isDoi = /^10\.\d{4,9}\/\S+$/i.test(term);
  if (isDoi) {
    const doi = cleanDoi(term);
    const url = OPENALEX_API + '/https://doi.org/' + encodeURIComponent(doi).replace(/%2F/gi, '/');
    const work = await fetchJson(url, 15000);
    const mapped = mapOpenAlexWork(work);
    return mapped ? [mapped] : [];
  }
  const params = new URLSearchParams({
    search: term,
    'per-page': '15',
    select: 'id,doi,ids,display_name,publication_year,cited_by_count,authorships,primary_location,best_oa_location,open_access,abstract_inverted_index'
  });
  const data = await fetchJson(OPENALEX_API + '?' + params.toString(), 15000);
  return (data.results || []).map(mapOpenAlexWork).filter(r => r && r.title);
}

async function searchPubMed(term) {
  const isDoi = /^10\.\d{4,9}\/\S+$/i.test(term);
  const query = isDoi ? cleanDoi(term) + '[DOI]' : term;
  const searchParams = new URLSearchParams({
    db: 'pubmed',
    term: query,
    retmax: '12',
    retmode: 'json',
    sort: 'relevance'
  });
  const searchData = await fetchJson(NCBI_API + 'esearch.fcgi?' + searchParams.toString(), 12000);
  const ids = searchData?.esearchresult?.idlist || [];
  if (!ids.length) return [];
  const sumParams = new URLSearchParams({ db: 'pubmed', id: ids.join(','), retmode: 'json' });
  const sumData = await fetchJson(NCBI_API + 'esummary.fcgi?' + sumParams.toString(), 12000);
  const result = sumData?.result || {};
  const rows = [];
  for (const id of ids) {
    const item = result[id];
    if (!item || !item.title) continue;
    const aids = Array.isArray(item.articleids) ? item.articleids : [];
    const doi = cleanDoi(aids.find(a => a.idtype === 'doi')?.value || '');
    const pmcRaw = String(aids.find(a => a.idtype === 'pmc')?.value || '').toUpperCase();
    const fullTextId = articleId.test(pmcRaw) ? pmcRaw : '';
    const authors = (item.authors || []).slice(0, 3).map(a => a?.name).filter(Boolean);
    if ((item.authors || []).length > 3) authors.push('et al.');
    const yearMatch = String(item.pubdate || '').match(/\b(19|20)\d{2}\b/);
    rows.push({
      title: String(item.title || '').replace(/<[^>]+>/g, '').replace(/\.$/, '').trim(),
      authors: authors.join(', '),
      journal: item.fulljournalname || item.source || '',
      year: yearMatch ? yearMatch[0] : '',
      citedBy: null,
      doi,
      url: doi ? 'https://doi.org/' + encodeURIComponent(doi).replace(/%2F/gi, '/') : 'https://pubmed.ncbi.nlm.nih.gov/' + encodeURIComponent(id) + '/',
      pdfUrl: fullTextId ? 'https://pmc.ncbi.nlm.nih.gov/articles/' + fullTextId + '/' : '',
      fullTextId,
      abstract: '',
      source: 'PubMed'
    });
  }
  return rows;
}

function mergeResults(lists) {
  const byKey = new Map();
  const merged = [];
  for (const list of lists) {
    for (const row of list) {
      const key = row.doi ? 'doi:' + row.doi.toLowerCase() : 't:' + normTitle(row.title);
      if (!key || key === 't:') continue;
      if (byKey.has(key)) {
        const existing = byKey.get(key);
        if (!existing.abstract && row.abstract) existing.abstract = row.abstract;
        if (!existing.pdfUrl && row.pdfUrl) existing.pdfUrl = row.pdfUrl;
        if (!existing.fullTextId && row.fullTextId) existing.fullTextId = row.fullTextId;
        if (existing.citedBy == null && row.citedBy != null) existing.citedBy = row.citedBy;
        if (existing.source && row.source && !existing.source.includes(row.source)) {
          existing.source = existing.source + ' + ' + row.source;
        }
      } else {
        byKey.set(key, row);
        merged.push(row);
      }
    }
  }
  return merged.slice(0, 25);
}

async function search(raw, options = {}) {
  const term = typeof raw === 'string' ? raw.trim() : '';
  if (!term || term.length > 300) throw failure(400, '请输入 1 至 300 字的检索词。');
  const mode = ['all', 'openalex', 'pubmed'].includes(options.source) ? options.source : 'all';
  const tasks = [];
  if (mode === 'all' || mode === 'openalex') tasks.push(searchOpenAlex(term));
  if (mode === 'all' || mode === 'pubmed') tasks.push(searchPubMed(term));
  const settled = await Promise.allSettled(tasks);
  const lists = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
  if (!lists.length) {
    const firstErr = settled.find(s => s.status === 'rejected')?.reason;
    throw failure(502, firstErr?.message || '暂时无法连接开放文献库，请稍后重试。');
  }
  return mergeResults(lists);
}

async function download(id) {
  if (typeof id !== 'string' || !articleId.test(id.trim())) throw failure(400, '全文编号无效。');
  const pmcid = id.trim().toUpperCase();
  const urls = [
    NCBI_API + 'efetch.fcgi?db=pmc&id=' + encodeURIComponent(pmcid) + '&retmode=xml',
    EPMC_API + encodeURIComponent(pmcid) + '/fullTextXML'
  ];
  let lastError;
  for (const target of urls) {
    try {
      const response = await fetch(target, {
        headers: { 'User-Agent': 'YanxuWorkbench/1.1' },
        signal: AbortSignal.timeout(30000)
      });
      if (response.status === 404) { lastError = failure(404, '这篇文章暂无可下载的开放全文。'); continue; }
      if (!response.ok) { lastError = failure(502, '上游全文接口返回 HTTP ' + response.status); continue; }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 12 * 1024 * 1024) throw failure(413, '全文超过 12 MB，请通过来源页面查看。');
        chunks.push(Buffer.from(chunk));
      }
      const xml = Buffer.concat(chunks);
      if (/<article[\s>]/.test(xml.toString('utf8'))) return xml;
      lastError = failure(502, '来源返回的文件无法识别为文章全文。');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || failure(502, '暂时无法获取开放全文，请直接点击原文链接查看。');
}

module.exports = { search, download };
