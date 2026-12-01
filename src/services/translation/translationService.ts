import crypto from 'crypto';
import {
  CANONICAL_DUTCH_TITLES,
  CANONICAL_DUTCH_META_TITLES,
  CANONICAL_DUTCH_EXCERPTS,
  CANONICAL_DUTCH_META_DESCRIPTIONS,
} from './canonicalDutch';

export {
  CANONICAL_DUTCH_TITLES,
  CANONICAL_DUTCH_META_TITLES,
  CANONICAL_DUTCH_EXCERPTS,
  CANONICAL_DUTCH_META_DESCRIPTIONS,
};

export interface TranslatableArticleFields {
  slug?: string;
  title: string;
  excerpt: string;
  content: string;
  meta_title: string;
  meta_description: string;
  keywords?: string[];
}

export interface TranslatedArticleResult {
  title: string;
  excerpt: string;
  content: string;
  meta_title: string;
  meta_description: string;
  keywords: string[];
  source_hash: string;
  translated_at: string;
  provider: string;
}

/**
 * Calculates a deterministic SHA-256 hash of the translatable source fields.
 * Used to detect changes and avoid redundant re-translations.
 */
export function calculateSourceHash(fields: TranslatableArticleFields): string {
  const payload = [
    fields.title.trim(),
    fields.excerpt.trim(),
    fields.content.trim(),
    fields.meta_title.trim(),
    fields.meta_description.trim(),
    (fields.keywords || []).map((k) => k.trim()).sort().join(','),
  ].join(':::');

  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Protected terms that must never be translated.
 * Includes brand names, author, and explicit RESET framework formations.
 * Note: Individual words (Rhythm, Energy, Systems, Execution, Tracking) are NOT protected
 * standalone so that normal sentences translate naturally into Dutch ("uitvoering", "systemen", etc.).
 */
export const PROTECTED_TERMS = [
  'Rhythm, Energy, Systems, Execution, Tracking',
  'Rhythm, Energy, Systems, Tracking, Execution',
  'Rhythm, Energy, Systems, Execution',
  'Rhythm, Energy, Systems en Execution',
  'RESET Blueprint®',
  'RESET Blueprint',
  'RESET-methode',
  'RESET Method',
  'RESET Framework',
  'RESET-framework',
  'RESET',
  'Lionel Eersteling',
  'Leaders Performance',
  'Founder Pressure Scan',
  'UNMASKED PRIVATE',
  'The Round Table',
  'Founder Mode',
  'Manager Mode',
];

/**
 * Normalizes and protects specific non-translatable tokens (author names, URLs, code blocks).
 */
export function protectNonTranslatables(text: string): { protectedText: string; tokens: Map<string, string> } {
  const tokens = new Map<string, string>();
  let counter = 0;

  const replaceWithToken = (match: string): string => {
    const placeholder = `[[LPTOKEN${counter++}]]`;
    tokens.set(placeholder, match);
    return placeholder;
  };

  // 1. Protect code blocks
  let protectedText = text.replace(/```[\s\S]*?```/g, replaceWithToken);
  protectedText = protectedText.replace(/`[^`\n]+`/g, replaceWithToken);

  // 2. Protect brand names, author names, and individual framework labels
  for (const term of PROTECTED_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // For single-word labels, enforce word boundaries so substrings aren't matched
    const pattern = /^\w+$/.test(term) ? new RegExp(`\\b${escaped}\\b`, 'g') : new RegExp(escaped, 'g');
    protectedText = protectedText.replace(pattern, replaceWithToken);
  }

  // 3. Protect URLs
  protectedText = protectedText.replace(/https?:\/\/[^\s)<>"]+/g, replaceWithToken);

  return { protectedText, tokens };
}

/**
 * Post-processes Dutch translations to match the brand style guide:
 * - Direct tone: "je" / "jouw" instead of formal "u" / "uw"
 * - Domain terms: standardized on "founder" / "founders" everywhere, including all compound words
 * - Executive phrasing: "uitvoering" instead of "executie", including compounds like "uitvoeringsprobleem"
 * - HR idioms: "senior hire" / "nieuwe hire" instead of "huurder" (tenant) or "oudere huur"
 * - Meetings: "meeting" / "vergadering" instead of literal "ontmoeting"
 * - Removes stray placeholder brackets around protected terms (e.g. "[RESET Blueprint®]" -> "RESET Blueprint®")
 */
export function applyDutchStyleRules(text: string): string {
  let styled = text;

  // 1. Tone of voice: replace formal "u / uw" with informal "je / jouw"
  styled = styled.replace(/\buw\b/gi, (m) => (m[0] === 'U' ? 'Je' : 'je'));
  styled = styled.replace(/\b([Uu])\b/g, (m) => (m === 'U' ? 'Je' : 'je'));

  // Restore 4 grammatically correct sentences that broken blanket verb rules affected:
  styled = styled.replace(/\bHet heb je hier gebracht\b/g, 'Het heeft je hier gebracht');
  styled = styled.replace(/\bJe kun je bedrijf niet herbouwen\b/g, 'Je kunt je bedrijf niet herbouwen');
  styled = styled.replace(/\bJe team heb je nodig\b/g, 'Je team heeft je nodig');
  styled = styled.replace(
    /\bHet managementteam dat je hebt geholpen\b/g,
    'Het managementteam dat je heeft geholpen'
  );

  // 2. Standardize on "founder" / "founders" everywhere, including all compound words
  // Founder mode compounds
  styled = styled.replace(/\b(Oprichter|Stichter)s?modus\b/g, 'Founder Mode');
  styled = styled.replace(/\b(oprichter|stichter)s?modus\b/g, 'founder-modus');

  // Co-founder
  styled = styled.replace(/\bMede[- ]?(oprichter|stichter)s?\b/g, (m) =>
    m.toLowerCase().endsWith('s') ? 'Co-founders' : 'Co-founder'
  );
  styled = styled.replace(/\bmede[- ]?(oprichter|stichter)s?\b/g, (m) =>
    m.toLowerCase().endsWith('s') ? 'co-founders' : 'co-founder'
  );

  // Specific high-frequency compound nouns
  styled = styled.replace(/\b(Oprichter|Stichter)s?interventie(s)?\b/gi, (m, p, s) => {
    const isCap = m[0] === m[0].toUpperCase();
    return `${isCap ? 'Founder' : 'founder'}-interventie${s || ''}`;
  });
  styled = styled.replace(/\b(Oprichter|Stichter)s?ambitie(s)?\b/gi, (m, p, s) => {
    const isCap = m[0] === m[0].toUpperCase();
    return `${isCap ? 'Founder' : 'founder'}-ambitie${s || ''}`;
  });
  styled = styled.replace(/\b(Oprichter|Stichter)s?val\b/gi, (m) => {
    const isCap = m[0] === m[0].toUpperCase();
    return isCap ? 'Foundersval' : 'foundersval';
  });
  styled = styled.replace(/\b(Oprichter|Stichter)s?afhankelijkheid\b/gi, (m) => {
    const isCap = m[0] === m[0].toUpperCase();
    return `${isCap ? 'Founder' : 'founder'}-afhankelijkheid`;
  });
  styled = styled.replace(/\b(Oprichter|Stichter)s?knelpunt(en)?\b/gi, (m, p, s) => {
    const isCap = m[0] === m[0].toUpperCase();
    return `${isCap ? 'Founder' : 'founder'}-bottleneck${s ? 's' : ''}`;
  });
  styled = styled.replace(/\b(Oprichter|Stichter)s?druk\b/gi, (m) => {
    const isCap = m[0] === m[0].toUpperCase();
    return `${isCap ? 'Founder' : 'founder'}-druk`;
  });
  styled = styled.replace(/\b(Oprichter|Stichter)s?rol(len)?\b/gi, (m, p, s) => {
    const isCap = m[0] === m[0].toUpperCase();
    return `${isCap ? 'Founder' : 'founder'}-rol${s || ''}`;
  });

  // Any remaining compounds prefixed with Oprichter / Stichter
  styled = styled.replace(/\b(Oprichter|Stichter)s?([a-zA-Z\u00C0-\u017F]+)/g, (m, p, rest) => {
    return `Founder-${rest.toLowerCase()}`;
  });
  styled = styled.replace(/\b(oprichter|stichter)s?([a-zA-Z\u00C0-\u017F]+)/g, (m, p, rest) => {
    return `founder-${rest.toLowerCase()}`;
  });

  // Standalone founder replacements
  styled = styled.replace(/\bStichters\b/g, 'Founders');
  styled = styled.replace(/\bstichters\b/g, 'founders');
  styled = styled.replace(/\bStichter\b/g, 'Founder');
  styled = styled.replace(/\bstichter\b/g, 'founder');

  styled = styled.replace(/\bOprichters\b/g, 'Founders');
  styled = styled.replace(/\boprichters\b/g, 'founders');
  styled = styled.replace(/\bOprichter\b/g, 'Founder');
  styled = styled.replace(/\boprichter\b/g, 'founder');

  // 3. Executive operations terminology: "uitvoering" instead of "executie"
  styled = styled.replace(/\b(Executie|executie)proble(em|men)\b/g, (m, e, end) => {
    const isCap = e[0] === 'E';
    return `${isCap ? 'Uitvoerings' : 'uitvoerings'}proble${end}`;
  });
  styled = styled.replace(/\b(Executie|executie)kracht\b/g, (m, e) => {
    const isCap = e[0] === 'E';
    return `${isCap ? 'Uitvoerings' : 'uitvoerings'}kracht`;
  });
  styled = styled.replace(/\b(Executie|executie)capaciteit\b/g, (m, e) => {
    const isCap = e[0] === 'E';
    return `${isCap ? 'Uitvoerings' : 'uitvoerings'}capaciteit`;
  });
  styled = styled.replace(/\b(Executie|executie)vraagstuk(ken)?\b/g, (m, e, end) => {
    const isCap = e[0] === 'E';
    return `${isCap ? 'Uitvoerings' : 'uitvoerings'}vraagstuk${end || ''}`;
  });
  styled = styled.replace(/\b(Executie|executie)fout(en)?\b/g, (m, e, end) => {
    const isCap = e[0] === 'E';
    return `${isCap ? 'Uitvoerings' : 'uitvoerings'}fout${end || ''}`;
  });
  styled = styled.replace(/\b(Executie|executie)risico('s|s)?\b/g, (m, e, end) => {
    const isCap = e[0] === 'E';
    return `${isCap ? 'Uitvoerings' : 'uitvoerings'}risico${end || ''}`;
  });
  styled = styled.replace(/\b(Executie|executie)([a-zA-Z\u00C0-\u017F]+)/g, (m, e, rest) => {
    const isCap = e[0] === 'E';
    return `${isCap ? 'Uitvoerings' : 'uitvoerings'}${rest.toLowerCase()}`;
  });

  styled = styled.replace(/\bExecutie\b/g, 'Uitvoering');
  styled = styled.replace(/\bexecutie\b/g, 'uitvoering');
  styled = styled.replace(/\bExecuties\b/g, 'Uitvoeringen');
  styled = styled.replace(/\bexecuties\b/g, 'uitvoeringen');

  // 4. HR idioms: "senior hire" / "nieuwe hire" instead of "huurder" (tenant) or "oudere huur"
  styled = styled.replace(/\b(Senior|senior)\s+huurders\b/g, (m, p) => (p[0] === 'S' ? 'Senior' : 'senior') + ' hires');
  styled = styled.replace(/\b(Senior|senior)\s+huurder\b/g, (m, p) => (p[0] === 'S' ? 'Senior' : 'senior') + ' hire');
  styled = styled.replace(/\b(Nieuwe|nieuwe)\s+huurders\b/g, (m, p) => (p[0] === 'N' ? 'Nieuwe' : 'nieuwe') + ' hires');
  styled = styled.replace(/\b(Nieuwe|nieuwe)\s+huurder\b/g, (m, p) => (p[0] === 'N' ? 'Nieuwe' : 'nieuwe') + ' hire');
  styled = styled.replace(/\b(Oudere|oudere|Oude|oude)\s+huurders\b/gi, 'senior hires');
  styled = styled.replace(/\b(Oudere|oudere|Oude|oude)\s+huurder\b/gi, 'senior hire');
  styled = styled.replace(/\b(Oudere|oudere|Oude|oude)\s+huren\b/gi, 'senior hires');
  styled = styled.replace(/\b(Oudere|oudere|Oude|oude)\s+huur\b/gi, 'senior hire');

  // 5. Idioms & literal machine translation fixes
  styled = styled.replace(/\bhalf rechts en half fout\b/gi, 'half gelijk en half ongelijk');
  styled = styled.replace(/\bhalf goed en half fout\b/gi, 'half gelijk en half ongelijk');
  styled = styled.replace(/\b(De|de)\s+ontmoeting\s+eindigde\b/g, (m, p) => (p[0] === 'D' ? 'De' : 'de') + ' meeting eindigde');

  styled = styled.replace(/\bJe opstarten opschalen\b/gi, 'Het schalen van je startup');
  styled = styled.replace(/\bje opstarten opschalen\b/gi, 'het schalen van je startup');
  styled = styled.replace(/\bWaarom is je winst niet\?/gi, 'Waarom groeit je winst niet?');
  styled = styled.replace(/\bReal Team Ownership\b/gi, 'Echt Teameigenaarschap');

  // Leftover fixes from machine translation artifacts:
  styled = styled.replace(/###\s+Exploitatie\s+Rhythm\b/g, '### Operationeel ritme');
  styled = styled.replace(/\bExploitatie\s+Rhythm\b/g, 'Operationeel ritme');
  styled = styled.replace(/\bexploitatie\s+rhythm\b/g, 'operationeel ritme');

  styled = styled.replace(/\bEnergy\s+beïnvloedt\s+het\s+oordeel\b/g, 'Energie beïnvloedt het oordeel');
  styled = styled.replace(/\benergy\s+beïnvloedt\s+het\s+oordeel\b/g, 'energie beïnvloedt het oordeel');

  styled = styled.replace(/Je hebt (nodig betere|beter nodig) (uitvoering|Execution)/gi, 'Je hebt betere uitvoering nodig');
  styled = styled.replace(/je hebt (nodig betere|beter nodig) (uitvoering|Execution)/gi, 'je hebt betere uitvoering nodig');

  // Strip stray placeholder brackets around protected terms
  styled = styled.replace(/\[\s*(RESET Blueprint®|RESET Blueprint|RESET)\s*\]/g, '$1');

  return styled;
}

export function enforceCanonicalMetaTitle(metaTitle: string, fallbackTitle: string): string {
  const brand = 'Leaders Performance';
  if (!metaTitle || !metaTitle.trim()) {
    return `${fallbackTitle} | ${brand}`;
  }
  // Strip any existing brand / pipe so we avoid duplicate or broken endings
  let clean = metaTitle
    .replace(/\|\s*Leaders\s+Performance\b/gi, '')
    .replace(/\bLeaders\s+Performance\b/gi, '')
    .trim();
  clean = clean.replace(/[-|:,]\s*$/, '').trim();
  if (!clean) clean = fallbackTitle;
  return `${clean} | ${brand}`;
}

export function restoreNonTranslatables(text: string, tokens: Map<string, string>): string {
  let restored = text;

  // Iterate over tokens and match flexible variations (Argos drops brackets/underscores, adds spaces)
  let idx = 0;
  for (const [, original] of tokens.entries()) {
    // Pattern to catch: [[LPTOKEN0]], [[ LPTOKEN0 ]], [[LP TOKEN 0]], LP TOKEN 0, __LP_TOKEN_0__, etc.
    const flexiblePattern = new RegExp(
      `(?:\\[\\[|__|\\b)\\s*LP[\\s_]*TOKEN[\\s_]*${idx}\\s*(?:\\]\\]|__|\\b)`,
      'gi'
    );
    restored = restored.replace(flexiblePattern, original);
    idx++;
  }

  // Safety Assertion: If any unrestored placeholder pattern remains, translation is defective
  if (/LP[\s_]*TOKEN/i.test(restored)) {
    throw new Error(
      `Translation safety check failed: unrestored placeholder found in output: ${restored.slice(0, 100)}...`
    );
  }

  return applyDutchStyleRules(restored);
}

export class TranslationService {
  private apiUrl: string;
  private apiKey?: string;
  private timeoutMs: number;
  private openaiApiKey?: string;
  private openaiBaseUrl?: string;
  private openaiModel: string;
  private deeplApiKey?: string;

  constructor() {
    this.apiUrl = (process.env.TRANSLATION_API_URL || 'http://127.0.0.1:5005').replace(/\/$/, '');
    this.apiKey = process.env.TRANSLATION_API_KEY;
    this.timeoutMs = Number(process.env.TRANSLATION_TIMEOUT_MS) || 60000;
    this.deeplApiKey = process.env.DEEPL_API_KEY;

    this.openaiApiKey = process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY;
    this.openaiBaseUrl =
      process.env.OPENAI_BASE_URL ||
      (process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY
        ? 'https://generativelanguage.googleapis.com/v1beta/openai/'
        : undefined);
    this.openaiModel =
      process.env.OPENAI_MODEL ||
      (process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY ? 'gemini-flash-latest' : 'gpt-4o-mini');
  }

  /**
   * Translates a single text or HTML snippet using the available provider:
   * 1. DeepL API (if DEEPL_API_KEY is configured)
   * 2. OpenAI / Gemini API with System Style Guide (if OPENAI_API_KEY or GEMINI_API_KEY is configured)
   * 3. Argos / LibreTranslate local engine (default fallback)
   */
  async translateSnippet(
    text: string,
    sourceLang: string = 'en',
    targetLang: string = 'nl',
    isHtml: boolean = false
  ): Promise<string> {
    if (!text || !text.trim()) {
      return text;
    }

    const { protectedText, tokens } = protectNonTranslatables(text);

    // DeepL translation provider
    if (this.deeplApiKey) {
      try {
        const raw = await this.translateWithDeepL(protectedText, sourceLang, targetLang, isHtml);
        return restoreNonTranslatables(raw, tokens);
      } catch (err: any) {
        console.warn('[TranslationService] DeepL call failed, falling back to local engine:', err.message);
      }
    }

    // OpenAI / Gemini translation provider
    if (this.openaiApiKey) {
      try {
        const raw = await this.translateWithOpenAI(protectedText, sourceLang, targetLang, isHtml);
        return restoreNonTranslatables(raw, tokens);
      } catch (err: any) {
        console.warn('[TranslationService] LLM call failed, falling back to local engine:', err.message);
      }
    }

    // Default engine: Argos / LibreTranslate HTTP endpoint
    try {
      const response = await fetch(`${this.apiUrl}/translate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { 'X-API-Key': this.apiKey } : {}),
        },
        body: JSON.stringify({
          q: protectedText,
          source: sourceLang,
          target: targetLang,
          format: isHtml ? 'html' : 'text',
          api_key: this.apiKey,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw new Error(`Translation API error (HTTP ${response.status}): ${errorBody || response.statusText}`);
      }

      const data = (await response.json()) as { translatedText?: string };
      if (!data || typeof data.translatedText !== 'string') {
        throw new Error('Translation API returned invalid JSON or missing translatedText');
      }

      return restoreNonTranslatables(data.translatedText, tokens);
    } catch (err: any) {
      console.warn(`[TranslationService] Engine call to ${this.apiUrl} failed:`, err.message);
      throw err;
    }
  }

  /**
   * DeepL Provider implementation with executive style parameters.
   */
  private async translateWithDeepL(
    text: string,
    sourceLang: string,
    targetLang: string,
    isHtml: boolean
  ): Promise<string> {
    const url = 'https://api.deepl.com/v2/translate';
    const params = new URLSearchParams({
      auth_key: this.deeplApiKey!,
      text,
      source_lang: sourceLang.toUpperCase(),
      target_lang: targetLang.toUpperCase(),
      formality: 'less', // "je" / "jouw" informal executive tone
      tag_handling: isHtml ? 'html' : 'plain',
    });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`DeepL API error (HTTP ${res.status}): ${await res.text().catch(() => '')}`);
    }

    const json = (await res.json()) as { translations?: Array<{ text: string }> };
    if (!json.translations || !json.translations[0]?.text) {
      throw new Error('DeepL API returned empty translation');
    }

    return json.translations[0].text;
  }

  /**
   * OpenAI / Gemini translation provider with embedded style guide and terminology glossary.
   */
  private async translateWithOpenAI(
    text: string,
    sourceLang: string,
    targetLang: string,
    isHtml: boolean
  ): Promise<string> {
    const prompt = `You are a native Dutch executive business translator for Leaders Performance (CEO Lionel Eersteling).
Translate the following ${isHtml ? 'HTML/rich text' : 'text'} from English to Dutch adhering strictly to these brand guidelines:
1. Tone of voice: direct, authoritative, informal executive ("je" and "jouw", NEVER "u" or "uw"). Always use natural, correct Dutch grammar.
2. Domain terminology:
   - Always use "founder" / "founders" (never "stichter", "stichters", "oprichter", or "oprichters"), including compounds like "founder-modus", "founder-interventie", "co-founder".
   - Use "uitvoering" for execution (compounds: "uitvoeringsprobleem").
   - Use "senior hire" / "senior hires" / "nieuwe hire" (never "huurder" or "oudere huur").
   - Use "meeting" or "vergadering" for business meetings (never "ontmoeting").
   - Protect placeholders like [[LPTOKEN0]] and __FENCED_CODE_0__ exactly without alterations.
3. Preserve all formatting, markdown headings (#, ##, ###), bullet lists (* or -), blank lines, and HTML tags unchanged.
4. Output ONLY the translated Dutch text — no introductory remarks, no explanations, no surrounding quotation marks, and no extra code fences.

Text to translate:
${text}`;

    const baseUrl = this.openaiBaseUrl || 'https://api.openai.com/v1';
    const endpoint = `${baseUrl.replace(/\/$/, '')}/chat/completions`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: this.openaiModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`LLM translation API error (HTTP ${res.status}): ${await res.text().catch(() => '')}`);
    }

    const json = (await res.json()) as any;
    const content = json.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('LLM translation API returned empty response');
    }

    return content.trim();
  }

  /**
   * Translates markdown content line by line and block by block, preserving:
   * - Markdown headings (#, ##, ###, etc.) even when followed by a single newline
   * - Bullet lists (- item, * item, • item)
   * - Numbered lists (1. item, 2. item)
   * - Blockquotes (> quote)
   * - Fenced code blocks (``` ... ```)
   * - HTML formatting within paragraphs (<strong>, <em>, <a>)
   */
  async translateMarkdownContent(markdown: string): Promise<string> {
    if (!markdown || !markdown.trim()) return markdown;

    // 1. Extract and preserve fenced code blocks
    const codeBlockPlaceholders: string[] = [];
    let codeCounter = 0;
    const textWithoutCode = markdown.replace(/```[\s\S]*?```/g, (match) => {
      const ph = `__FENCED_CODE_${codeCounter++}__`;
      codeBlockPlaceholders.push(match);
      return ph;
    });

    // 1b. Fast full-document LLM translation when using OpenAI/Gemini (cohesive Dutch flow, 1 call instead of 50+)
    if (!this.deeplApiKey && this.openaiApiKey && textWithoutCode.length <= 20000) {
      try {
        const { protectedText, tokens } = protectNonTranslatables(textWithoutCode);
        const rawLlm = await this.translateWithOpenAI(protectedText, 'en', 'nl', false);
        let restoredLlm = restoreNonTranslatables(rawLlm, tokens);
        for (let c = 0; c < codeBlockPlaceholders.length; c++) {
          restoredLlm = restoredLlm.replace(`__FENCED_CODE_${c}__`, codeBlockPlaceholders[c]);
        }

        const enHeadings = (markdown.match(/^\s*#{1,6}\s+/gm) || []).length;
        const nlHeadings = (restoredLlm.match(/^\s*#{1,6}\s+/gm) || []).length;
        if (enHeadings === nlHeadings && restoredLlm.trim().length > 0) {
          return restoredLlm;
        }
        console.warn(
          `[TranslationService] Full-document LLM heading mismatch (EN=${enHeadings}, NL=${nlHeadings}); falling back to line-by-line.`
        );
      } catch (err: any) {
        console.warn('[TranslationService] Full-document LLM translation failed; falling back to line-by-line:', err.message);
      }
    }

    // 2. Parse line by line to keep headings and list items strictly separated
    const rawLines = textWithoutCode.split('\n');
    const outputLines: string[] = [];
    let paragraphBuffer: string[] = [];

    const flushParagraph = async () => {
      if (paragraphBuffer.length === 0) return;
      const paragraphText = paragraphBuffer.join(' ').trim();
      paragraphBuffer = [];
      if (!paragraphText) return;

      const translated = await this.translateSnippet(paragraphText, 'en', 'nl', true);
      outputLines.push(translated);
    };

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const trimmed = line.trim();

      // Empty line -> flush paragraph and push empty line
      if (!trimmed) {
        await flushParagraph();
        outputLines.push('');
        continue;
      }

      // Preserved fenced code block marker
      if (/^__FENCED_CODE_\d+__$/.test(trimmed)) {
        await flushParagraph();
        outputLines.push(trimmed);
        continue;
      }

      // Markdown heading (# to ######)
      const headingMatch = line.match(/^(\s*#{1,6}\s+)(.*)$/);
      if (headingMatch) {
        await flushParagraph();
        const hashes = headingMatch[1];
        const headingText = headingMatch[2].trim();
        const translatedHeading = await this.translateSnippet(headingText, 'en', 'nl', false);
        outputLines.push(`${hashes.trimEnd()} ${translatedHeading}`);
        continue;
      }

      // Blockquote (> Quote)
      const quoteMatch = line.match(/^(\s*>\s*)(.*)$/);
      if (quoteMatch) {
        await flushParagraph();
        const quotePrefix = quoteMatch[1];
        const quoteText = quoteMatch[2].trim();
        const translatedQuote = await this.translateSnippet(quoteText, 'en', 'nl', false);
        outputLines.push(`${quotePrefix.trimEnd()} ${translatedQuote}`);
        continue;
      }

      // Bullet list item (- item, * item, • item)
      const bulletMatch = line.match(/^(\s*[-*•]\s+)(.*)$/);
      if (bulletMatch) {
        await flushParagraph();
        const bulletPrefix = bulletMatch[1].replace('•', '-');
        const itemText = bulletMatch[2].trim();
        const translatedItem = await this.translateSnippet(itemText, 'en', 'nl', false);
        outputLines.push(`${bulletPrefix.trimEnd()} ${translatedItem}`);
        continue;
      }

      // Numbered list item (1. item, 2. item)
      const numberedMatch = line.match(/^(\s*\d+\.\s+)(.*)$/);
      if (numberedMatch) {
        await flushParagraph();
        const numPrefix = numberedMatch[1];
        const itemText = numberedMatch[2].trim();
        const translatedItem = await this.translateSnippet(itemText, 'en', 'nl', false);
        outputLines.push(`${numPrefix.trimEnd()} ${translatedItem}`);
        continue;
      }

      // Horizontal rule (--- or ***)
      if (/^(\s*[-*_]\s*){3,}$/.test(line)) {
        await flushParagraph();
        outputLines.push(line);
        continue;
      }

      // Normal paragraph line: buffer it
      paragraphBuffer.push(trimmed);
    }

    // Flush any trailing paragraph
    await flushParagraph();

    // 3. Restore fenced code blocks
    let finalMarkdown = outputLines.join('\n');
    for (let c = 0; c < codeBlockPlaceholders.length; c++) {
      finalMarkdown = finalMarkdown.replace(`__FENCED_CODE_${c}__`, codeBlockPlaceholders[c]);
    }

    // 4. Structural verification: verify heading count matches
    const enHeadings = (markdown.match(/^\s*#{1,6}\s+/gm) || []).length;
    const nlHeadings = (finalMarkdown.match(/^\s*#{1,6}\s+/gm) || []).length;
    if (enHeadings !== nlHeadings) {
      console.warn(
        `[TranslationService] Heading count discrepancy: English had ${enHeadings} headings, Dutch has ${nlHeadings}.`
      );
    }

    return finalMarkdown;
  }

  /**
   * Translates all translatable article fields from English to Dutch.
   */
  async translateArticle(fields: TranslatableArticleFields): Promise<TranslatedArticleResult> {
    const sourceHash = calculateSourceHash(fields);

    console.log(`[TranslationService] Translating article "${fields.title}" to Dutch...`);

    const slugKey = fields.slug ? fields.slug.toLowerCase().trim() : '';

    const [translatedTitle, translatedExcerpt, translatedContent, translatedMetaTitle, translatedMetaDesc] =
      await Promise.all([
        this.translateSnippet(fields.title, 'en', 'nl', false),
        this.translateSnippet(fields.excerpt, 'en', 'nl', false),
        this.translateMarkdownContent(fields.content),
        this.translateSnippet(fields.meta_title, 'en', 'nl', false),
        this.translateSnippet(fields.meta_description, 'en', 'nl', false),
      ]);

    // Translate keywords array
    let translatedKeywords: string[] = [];
    if (fields.keywords && fields.keywords.length > 0) {
      translatedKeywords = await Promise.all(
        fields.keywords.map((k) => this.translateSnippet(k, 'en', 'nl', false).catch(() => k))
      );
    }

    // Apply canonical titles, canonical meta titles, canonical excerpts, and canonical meta descriptions
    const finalTitle =
      slugKey && CANONICAL_DUTCH_TITLES[slugKey]
        ? CANONICAL_DUTCH_TITLES[slugKey]
        : translatedTitle;

    const finalMetaTitle =
      slugKey && CANONICAL_DUTCH_META_TITLES[slugKey]
        ? CANONICAL_DUTCH_META_TITLES[slugKey]
        : enforceCanonicalMetaTitle(translatedMetaTitle, finalTitle);

    const finalExcerpt =
      slugKey && CANONICAL_DUTCH_EXCERPTS[slugKey]
        ? CANONICAL_DUTCH_EXCERPTS[slugKey]
        : translatedExcerpt;

    const finalMetaDesc =
      slugKey && CANONICAL_DUTCH_META_DESCRIPTIONS[slugKey]
        ? CANONICAL_DUTCH_META_DESCRIPTIONS[slugKey]
        : applyDutchStyleRules(translatedMetaDesc);

    console.log(`[TranslationService] Successfully translated article to Dutch: "${finalTitle}"`);

    return {
      title: finalTitle,
      excerpt: finalExcerpt,
      content: translatedContent,
      meta_title: finalMetaTitle,
      meta_description: finalMetaDesc,
      keywords: translatedKeywords,
      source_hash: sourceHash,
      translated_at: new Date().toISOString(),
      provider: this.deeplApiKey
        ? 'deepl'
        : this.openaiApiKey
        ? process.env.OPENAI_API_KEY
          ? 'openai'
          : 'gemini'
        : 'libretranslate',
    };
  }
}

export const translationService = new TranslationService();
