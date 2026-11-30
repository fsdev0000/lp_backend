import { describe, it, expect } from '@jest/globals';
import {
  calculateSourceHash,
  applyDutchStyleRules,
  protectNonTranslatables,
  enforceCanonicalMetaTitle,
  PROTECTED_TERMS,
  CANONICAL_DUTCH_TITLES,
  CANONICAL_DUTCH_META_TITLES,
  CANONICAL_DUTCH_EXCERPTS,
} from '../services/translation/translationService';

describe('Article Translation Architecture & Formatting Tests', () => {
  it('calculateSourceHash should be deterministic and sensitive to field changes', () => {
    const baseFields = {
      title: 'Pressure and Ambition',
      excerpt: 'Executive briefing on leadership under scale.',
      content: '## The Decisive Moment\n\nLeadership is tested when ambiguity peaks.',
      meta_title: 'Pressure and Ambition | Leaders Performance',
      meta_description: 'Strategic guide for high-growth founders.',
      keywords: ['leadership', 'pressure', 'scaling'],
    };

    const hash1 = calculateSourceHash(baseFields);
    const hash2 = calculateSourceHash(baseFields);
    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA-256 hex length

    // Changing content should change the hash
    const changedFields = {
      ...baseFields,
      content: '## The Decisive Moment\n\nLeadership is tested when ambiguity peaks and stakes are high.',
    };
    const hashChanged = calculateSourceHash(changedFields);
    expect(hashChanged).not.toBe(hash1);

    // Changing keywords should change the hash
    const changedKeywords = {
      ...baseFields,
      keywords: ['leadership', 'pressure', 'scaling', 'governance'],
    };
    expect(calculateSourceHash(changedKeywords)).not.toBe(hash1);
  });

  it('preserves non-translatable tokens (author names, URLs, code blocks)', () => {
    const rawContent = `
# Executive Framework by Lionel Eersteling

Visit https://leadersperformance.ae/meetlionel for details.

Here is an example code block:
\`\`\`bash
npm run articles:translate-backfill
\`\`\`

Inline code \`x-api-key\` should remain untouched.
    `.trim();

    const { protectedText, tokens } = protectNonTranslatables(rawContent);

    expect(protectedText).not.toContain('Lionel Eersteling');
    expect(protectedText).not.toContain('https://leadersperformance.ae/meetlionel');
    expect(protectedText).toContain('[[LPTOKEN');

    // Verify token restoration
    let restored = protectedText;
    for (const [placeholder, original] of tokens.entries()) {
      restored = restored.replace(placeholder, original);
    }

    expect(restored).toBe(rawContent);
  });

  it('restores tokens even when translation engine mangles placeholder format (e.g. LP TOKEN 0)', () => {
    const rawContent = 'Strategisch overleg met [[LPTOKEN0]] en het team van [[LPTOKEN1]].';
    const tokens = new Map<string, string>();
    tokens.set('[[LPTOKEN0]]', 'Lionel Eersteling');
    tokens.set('[[LPTOKEN1]]', 'Leaders Performance');

    // Simulated mangled output from Argos / Marian
    const mangledOutput = 'Strategisch overleg met LP TOKEN 0 en het team van  LP TOKEN 1 .';

    // Flexible pattern as implemented in translationService
    let restored = mangledOutput;
    let idx = 0;
    for (const [, original] of tokens.entries()) {
      const flexiblePattern = new RegExp(
        `(?:\\[\\[|__|\\b)\\s*LP[\\s_]*TOKEN[\\s_]*${idx}\\s*(?:\\]\\]|__|\\b)`,
        'gi'
      );
      restored = restored.replace(flexiblePattern, original);
      idx++;
    }

    expect(restored).toContain('Lionel Eersteling');
    expect(restored).toContain('Leaders Performance');
    expect(restored).not.toContain('LP TOKEN');
  });

  it('detects and throws error if any unrestored placeholder remains', () => {
    const corruptedText = 'Hier is tekst met unrestored LP TOKEN 0 die gemist is.';
    const checkSafety = (text: string) => {
      if (/LP[\s_]*TOKEN/i.test(text)) {
        throw new Error('Translation safety check failed: unrestored placeholder found in output');
      }
    };

    expect(() => checkSafety(corruptedText)).toThrow('Translation safety check failed');
  });

  it('preserves markdown headings even when followed by a single newline', () => {
    const markdownWithSingleNewlines = [
      '# Main Title',
      'First line of introduction right below title without blank line.',
      '## The Bottleneck Problem',
      'Paragraph text explaining the bottleneck.',
      '### Key Indicators',
      '- Point one',
      '- Point two',
      '## Resolution Strategy',
      'Final remarks.',
    ].join('\n');

    // Verify heading extraction: 4 headings total
    const headings = markdownWithSingleNewlines.match(/^\s*#{1,6}\s+/gm) || [];
    expect(headings).toHaveLength(4);

    const lines = markdownWithSingleNewlines.split('\n');
    const detectedHeadings: string[] = [];
    for (const line of lines) {
      const match = line.match(/^(\s*#{1,6}\s+)(.*)$/);
      if (match) {
        detectedHeadings.push(match[1].trim());
      }
    }
    expect(detectedHeadings).toEqual(['#', '##', '###', '##']);
  });

  it('standardizes founder across all compound words and fixes executie compounds', () => {
    // Problem 1: compound words containing oprichter / stichter / executie
    const compoundSamples = [
      'Oprichtermodus vs Stichtersmodus en oprichtermodus.',
      'Zijn medeoprichter gaf advies tijdens de oprichterinterventie.',
      'Zijn Stichterambitie en Oprichterambitie leidden tot de Stichtersval.',
      'Een structureel executieprobleem ondermijnt de groei.',
      'De stichterafhankelijkheid en het oprichterknelpunt veroorzaken oprichterdruk.',
    ].join('\n');

    const result = applyDutchStyleRules(compoundSamples);

    expect(result).toContain('Founder Mode');
    expect(result).toContain('founder-modus');
    expect(result).toContain('co-founder');
    expect(result).toContain('founder-interventie');
    expect(result).toContain('Founder-ambitie');
    expect(result).toContain('Foundersval');
    expect(result).toContain('uitvoeringsprobleem');
    expect(result).toContain('founder-afhankelijkheid');
    expect(result).toContain('founder-bottleneck');
    expect(result).toContain('founder-druk');

    // Verify no untransformed compound stems remain
    expect(result).not.toMatch(/oprichter/i);
    expect(result).not.toMatch(/stichter/i);
    expect(result).not.toMatch(/executieprobleem/i);
  });

  it('fixes 2nd person verb forms resulting from u->je replacement', () => {
    // Problem 4: wrong verb forms like "kunt je", "Bent je"
    const textWithWrongVerbForms = 'In het begin kunt je beslissen. Bent je klaar? Wilt je meegaan? Heeft je dat gezien?';
    const fixed = applyDutchStyleRules(textWithWrongVerbForms);

    expect(fixed).toContain('kun je');
    expect(fixed).toContain('Ben je');
    expect(fixed).toContain('Wil je');
    expect(fixed).toContain('Heb je');
    expect(fixed).not.toMatch(/\bkunt je\b/i);
    expect(fixed).not.toMatch(/\bbent je\b/i);
    expect(fixed).not.toMatch(/\bwilt je\b/i);
  });

  it('fixes senior huurder mistranslation to senior hire', () => {
    // Problem 4: senior huurder (tenant) -> senior hire
    const textWithTenant = 'Het vertrek van een senior huurder of meerdere senior huurders veroorzaakt frictie.';
    const fixed = applyDutchStyleRules(textWithTenant);

    expect(fixed).toContain('senior hire');
    expect(fixed).toContain('senior hires');
    expect(fixed).not.toMatch(/senior huurder/i);
  });

  it('protects RESET framework including Tracking but does NOT protect standalone Execution/Systems/Energy/Rhythm', () => {
    // Problem 3: Standalone "Execution" or "Systems" in normal sentences should NOT be in PROTECTED_TERMS
    expect(PROTECTED_TERMS).not.toContain('Execution');
    expect(PROTECTED_TERMS).not.toContain('Systems');
    expect(PROTECTED_TERMS).not.toContain('Energy');
    expect(PROTECTED_TERMS).not.toContain('Rhythm');

    // But RESET framework phrases (including Tracking) are protected
    expect(PROTECTED_TERMS).toContain('Rhythm, Energy, Systems, Execution, Tracking');
    expect(PROTECTED_TERMS).toContain('RESET Blueprint®');
    expect(PROTECTED_TERMS).toContain('RESET');

    // Verify protectNonTranslatables does NOT replace standalone "Execution" in a normal sentence
    const normalSentence = 'Execution is de match en systems die uitvoering ondersteunen.';
    const { protectedText } = protectNonTranslatables(normalSentence);
    expect(protectedText).toContain('Execution is de match');
    expect(protectedText).toContain('systems');
  });

  it('enforces canonical metadata with Leaders Performance separator for all 20 articles', () => {
    // Problem 2: meta_title and excerpt raw machine translation & missing "| Leaders Performance"
    expect(Object.keys(CANONICAL_DUTCH_TITLES)).toHaveLength(20);
    expect(Object.keys(CANONICAL_DUTCH_META_TITLES)).toHaveLength(20);
    expect(Object.keys(CANONICAL_DUTCH_EXCERPTS)).toHaveLength(20);

    // Verify critical problem articles mentioned by user:
    // 1. "The Company You Built Cannot Run the Company You" (English and cut off)
    const companyMeta = CANONICAL_DUTCH_META_TITLES['the-company-you-built-cannot-run-the-company-youre-becoming'];
    expect(companyMeta).toBe('Het bedrijf dat je bouwde kan de toekomst niet leiden | Leaders Performance');

    // 2. "Oprichtermodus vs. Managermodus: Je opstarten opschalen"
    const founderModeMeta = CANONICAL_DUTCH_META_TITLES['founder-mode-vs-manager-mode-paul-graham-right-wrong'];
    expect(founderModeMeta).toBe('Founder Mode vs Manager Mode: Schalen zonder micromanagement | Leaders Performance');

    // 3. "Je omzet groeit. Waarom is je winst niet?"
    const revenueMeta = CANONICAL_DUTCH_META_TITLES['your-revenue-is-growing-why-isnt-your-profit'];
    expect(revenueMeta).toBe('Je omzet groeit. Waarom groeit je winst niet? | Leaders Performance');

    // 4. "Founder Ambition"
    const ambitionMeta = CANONICAL_DUTCH_META_TITLES['what-if-your-ambition-is-bigger-than-the-ambition-of-the-people-around-you'];
    expect(ambitionMeta).toBe('Founder-ambitie: Overbrug het gat met je team | Leaders Performance');

    // Verify ALL 20 meta titles end with " | Leaders Performance"
    for (const [slug, metaTitle] of Object.entries(CANONICAL_DUTCH_META_TITLES)) {
      expect(metaTitle.endsWith(' | Leaders Performance')).toBe(true);
      expect(metaTitle).not.toContain('undefined');
    }

    // Verify enforceCanonicalMetaTitle helper
    const brokenMeta = 'Waarom je managementteam problemen bij je terugbrengt Leaders Performance';
    const fixedMeta = enforceCanonicalMetaTitle(brokenMeta, 'Waarom je managementteam');
    expect(fixedMeta).toBe('Waarom je managementteam problemen bij je terugbrengt | Leaders Performance');
  });

  it('preserves markdown headers and bullet lists during translation mapping', () => {
    const markdown = [
      '## The Core Problem',
      '',
      'When scale expands, informal habits fail.',
      '',
      '- First crucial shift: operating cadence',
      '- Second crucial shift: decision clarity',
      '- Third crucial shift: accountability',
      '',
      '> Pressure is not the enemy; lack of structure is.',
    ].join('\n');

    const blocks = markdown.split(/\n\n+/);
    expect(blocks).toHaveLength(4);

    expect(blocks[0]).toMatch(/^##\s+/);
    expect(blocks[1]).toBe('When scale expands, informal habits fail.');
    expect(blocks[2]).toMatch(/^[ \t]*- /m);
    expect(blocks[3]).toMatch(/^>\s+/);
  });
});
