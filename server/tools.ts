import * as cheerio from 'cheerio';
import type OpenAI from 'openai';
import type { ToolMetadata, ToolName } from '../src/types/api.ts';

const FETCH_TIMEOUT_MS = 12000;
const USER_AGENT = 'QueryRouterAPI/1.0 (Research Agent Workbench)';

export const TOOL_METADATA: ToolMetadata[] = [
  {
    name: 'duckduckgo_search',
    langchainEquivalent: 'DuckDuckGoSearchRun()',
    source: 'DuckDuckGo Web & Instant Answer',
    description:
      'Search the web via DuckDuckGo for current events, general web facts, documentation, news, and recent developments.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query string to send to DuckDuckGo.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'wikipedia',
    langchainEquivalent: 'WikipediaQueryRun(api_wrapper=WikipediaAPIWrapper())',
    source: 'English Wikipedia API',
    description:
      'Look up encyclopedic summaries, historical context, biographies, definitions, and established scientific concepts on Wikipedia.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Topic or entity name to look up on Wikipedia.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'arxiv',
    langchainEquivalent: 'ArxivQueryRun()',
    source: 'arXiv Export API',
    description:
      'Search arXiv preprints and research papers in computer science, physics, mathematics, quantitative biology, and machine learning.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Research topic, paper title, author, or arXiv search query.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'pubmed',
    langchainEquivalent: 'PubmedQueryRun()',
    source: 'NCBI PubMed E-utilities',
    description:
      'Search PubMed for peer-reviewed biomedical literature, clinical trials, pharmacology, and medical studies.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Biomedical search terms, conditions, drugs, or clinical study keywords.',
        },
      },
      required: ['query'],
    },
  },
];

export const OPENAI_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = TOOL_METADATA.map(
  (tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  })
);

function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function truncateText(input: string, maxLength = 3200): string {
  if (input.length <= maxLength) {
    return input;
  }
  return `${input.slice(0, maxLength - 3)}...`;
}

function unwrapDuckDuckGoRedirect(rawHref: string): string {
  if (!rawHref) return '';
  try {
    const normalized = rawHref.startsWith('//') ? `https:${rawHref}` : rawHref;
    const parsed = new URL(normalized, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg && (uddg.startsWith('http://') || uddg.startsWith('https://'))) {
      return uddg;
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

export async function runDuckDuckGoSearch(query: string): Promise<string> {
  const cleanQuery = normalizeWhitespace(query);
  if (!cleanQuery) {
    return 'No output found';
  }

  const results: string[] = [];

  try {
    const htmlUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;
    const htmlResp = await fetch(htmlUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (htmlResp.ok) {
      const html = await htmlResp.text();
      const $ = cheerio.load(html);
      $('.result').each((index, el) => {
        if (index >= 5) return false;
        const titleEl = $(el).find('.result__a').first();
        const snippetEl = $(el).find('.result__snippet').first();
        const title = normalizeWhitespace(titleEl.text());
        const snippet = normalizeWhitespace(snippetEl.text());
        const href = unwrapDuckDuckGoRedirect(titleEl.attr('href') || '');
        if (title || snippet) {
          const line = [
            `[${index + 1}] ${title || 'Result'}`,
            snippet ? `Snippet: ${snippet}` : '',
            href ? `URL: ${href}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          results.push(line);
        }
      });
    }
  } catch {
    // Fall through to Instant Answer API fallback
  }

  if (results.length === 0) {
    try {
      const apiUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&skip_disambig=1`;
      const apiResp = await fetch(apiUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (apiResp.ok) {
        const data = (await apiResp.json()) as {
          Heading?: string;
          AbstractText?: string;
          AbstractURL?: string;
          RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
        };
        if (data.AbstractText) {
          results.push(
            `Title: ${data.Heading || cleanQuery}\nSummary: ${data.AbstractText}\nURL: ${data.AbstractURL || ''}`
          );
        }
        if (Array.isArray(data.RelatedTopics)) {
          for (const topic of data.RelatedTopics.slice(0, 4)) {
            if (topic.Text) {
              results.push(`Related: ${topic.Text}${topic.FirstURL ? `\nURL: ${topic.FirstURL}` : ''}`);
            }
          }
        }
      }
    } catch {
      // Handled below
    }
  }

  if (results.length === 0) {
    return 'No good DuckDuckGo Search Result was found';
  }

  return truncateText(results.join('\n\n'));
}

export async function runWikipediaQuery(query: string): Promise<string> {
  const cleanQuery = normalizeWhitespace(query);
  if (!cleanQuery) {
    return 'No output found';
  }

  const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    cleanQuery
  )}&utf8=&format=json&srlimit=3`;

  const searchResp = await fetch(searchUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!searchResp.ok) {
    throw new Error(`Wikipedia search failed with status ${searchResp.status}`);
  }

  const searchData = (await searchResp.json()) as {
    query?: {
      search?: Array<{ title: string; pageid: number }>;
    };
  };

  const hits = searchData.query?.search ?? [];
  if (hits.length === 0) {
    return 'No good Wikipedia Search Result was found';
  }

  const titles = hits.map((h) => h.title).join('|');
  const extractUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|info&inprop=url&exintro=true&explaintext=true&exsentences=6&titles=${encodeURIComponent(
    titles
  )}&format=json`;

  const extractResp = await fetch(extractUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!extractResp.ok) {
    throw new Error(`Wikipedia extract fetch failed with status ${extractResp.status}`);
  }

  const extractData = (await extractResp.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          title?: string;
          extract?: string;
          fullurl?: string;
        }
      >;
    };
  };

  const pages = Object.values(extractData.query?.pages ?? {});
  const formatted = pages
    .filter((p) => p.title && p.extract)
    .map((p) => `Page: ${p.title}\nURL: ${p.fullurl || ''}\nSummary: ${normalizeWhitespace(p.extract || '')}`);

  if (formatted.length === 0) {
    return 'No good Wikipedia Search Result was found';
  }

  return truncateText(formatted.join('\n\n'));
}

export async function runArxivQuery(query: string): Promise<string> {
  const cleanQuery = normalizeWhitespace(query);
  if (!cleanQuery) {
    return 'No output found';
  }

  const arxivUrl = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(
    cleanQuery
  )}&start=0&max_results=3`;

  const resp = await fetch(arxivUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!resp.ok) {
    throw new Error(`arXiv query failed with status ${resp.status}`);
  }

  const xml = await resp.text();
  const $ = cheerio.load(xml, { xmlMode: true });
  const entries: string[] = [];

  $('entry').each((_, el) => {
    const title = normalizeWhitespace($(el).find('title').first().text());
    const published = normalizeWhitespace($(el).find('published').first().text()).slice(0, 10);
    const summary = normalizeWhitespace($(el).find('summary').first().text());
    const idUrl = normalizeWhitespace($(el).find('id').first().text());
    const authors = $(el)
      .find('author > name')
      .map((__, a) => normalizeWhitespace($(a).text()))
      .get()
      .slice(0, 5)
      .join(', ');

    if (title) {
      entries.push(
        `Published: ${published || 'Unknown'}\nTitle: ${title}\nAuthors: ${authors || 'Unknown'}\nURL: ${idUrl}\nSummary: ${summary}`
      );
    }
  });

  if (entries.length === 0) {
    return 'No good Arxiv Result was found';
  }

  return truncateText(entries.join('\n\n'));
}

export async function runPubmedQuery(query: string): Promise<string> {
  const cleanQuery = normalizeWhitespace(query);
  if (!cleanQuery) {
    return 'No output found';
  }

  const esearchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(
    cleanQuery
  )}&retmax=3&retmode=json`;

  const searchResp = await fetch(esearchUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!searchResp.ok) {
    throw new Error(`PubMed search failed with status ${searchResp.status}`);
  }

  const searchData = (await searchResp.json()) as {
    esearchresult?: { idlist?: string[] };
  };

  const ids = searchData.esearchresult?.idlist ?? [];
  if (ids.length === 0) {
    return 'No PubMed articles found for this query.';
  }

  const efetchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${encodeURIComponent(
    ids.join(',')
  )}&retmode=xml`;

  const fetchResp = await fetch(efetchUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!fetchResp.ok) {
    throw new Error(`PubMed fetch failed with status ${fetchResp.status}`);
  }

  const xml = await fetchResp.text();
  const $ = cheerio.load(xml, { xmlMode: true });
  const articles: string[] = [];

  $('PubmedArticle').each((_, el) => {
    const pmid = normalizeWhitespace($(el).find('MedlineCitation > PMID').first().text());
    const title = normalizeWhitespace($(el).find('ArticleTitle').first().text());
    const journal = normalizeWhitespace($(el).find('Journal > Title').first().text());
    const year = normalizeWhitespace(
      $(el).find('JournalIssue > PubDate > Year').first().text() ||
        $(el).find('JournalIssue > PubDate > MedlineDate').first().text()
    );
    const abstractText = normalizeWhitespace(
      $(el)
        .find('Abstract > AbstractText')
        .map((__, abs) => $(abs).text())
        .get()
        .join(' ')
    );

    if (title) {
      articles.push(
        `Published: ${year || 'Unknown'}\nTitle: ${title}\nJournal: ${journal || 'PubMed'}\nURL: https://pubmed.ncbi.nlm.nih.gov/${pmid}/\nSummary: ${
          abstractText || 'No abstract available.'
        }`
      );
    }
  });

  if (articles.length === 0) {
    return 'No PubMed articles found for this query.';
  }

  return truncateText(articles.join('\n\n'));
}

export const toolRepo: Record<ToolName, (query: string) => Promise<string>> = {
  duckduckgo_search: runDuckDuckGoSearch,
  wikipedia: runWikipediaQuery,
  arxiv: runArxivQuery,
  pubmed: runPubmedQuery,
};
