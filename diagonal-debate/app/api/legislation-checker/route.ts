import { NextRequest, NextResponse } from "next/server"
import { rateLimiter } from "@/lib/rateLimiter"
import { GeminiError, extractJsonFromText, generateGeminiText } from "@/lib/gemini"

interface LanguageToolMatch {
  message: string;
  offset: number;
  length: number;
  context: { text: string; offset: number; length: number } | string;
  replacements: Array<{ value: string }>;
  rule: { id: string; description: string; issueType?: string };
}

interface GeminiReviewPayload {
  grammar?: unknown;
  readability?: {
    score?: unknown;
    suggestions?: unknown;
  };
  aiSuggestions?: unknown;
  overallScore?: unknown;
  isSubmittable?: unknown;
}

// Strict template compliance checks for Bill, Resolution, Amendment
function checkTemplateErrors(type: string, body: string, title?: string): string[] {
  const errors: string[] = [];

  // New: Block title in body (case-insensitive, but must be at least 8 chars)
  if (title && title.trim().length >= 8) {
    const normTitle = title.replace(/\s+/g, ' ').trim().toLowerCase();
    const normBodyLower = body.replace(/\s+/g, ' ').toLowerCase();
    if (normBodyLower.includes(normTitle)) {
      errors.push("Do not type or paste your legislation's title in the body text. Only include the body of your legislation here.");
    }
  }

  if (type === 'bill') {
    // Required sections in order
    const requiredSections = [
      'SECTION 1.',
      'SECTION 2.',
      'SECTION 3.',
      'SECTION 4.',
      'SECTION 5.',
      'SECTION 6.'
    ];
    // Find all section headers and their order (case sensitive)
    const sectionRegex = /SECTION \d+\./g;
    const foundSections = [];
    let match;
    while ((match = sectionRegex.exec(body)) !== null) {
      foundSections.push(match[0]); // do not uppercase
    }
    // Check for missing or out-of-order sections (case sensitive)
    for (let i = 0; i < requiredSections.length; i++) {
      if (foundSections[i] !== requiredSections[i]) {
        // Check if a lower/mixed case version exists
        const regexLoose = new RegExp(requiredSections[i].replace('.', '\\.'), 'i');
        const looseMatch = body.match(regexLoose);
        if (looseMatch) {
          errors.push(`Section header '${looseMatch[0]}' is not in the correct format. Use '${requiredSections[i]}' (all caps, with a period).`);
        } else {
          errors.push(`Missing or out-of-order: ${requiredSections[i]}`);
        }
      }
    }
    // --- LOGGING FOR DEBUG ---
    // Check SECTION 5 content (case sensitive)
    const section5Match = body.match(/SECTION 5\.[\s\S]*?(?=SECTION 6\.|$)/);
    let section5Text = '';
    if (section5Match) {
      section5Text = section5Match[0];
      const datePattern = /(FY \d{4}|Fiscal Year \d{4}|[A-Z][a-z]+ \d{1,2}(?:st|nd|rd|th)?, \d{4})/i;
      const immediatePattern = /IMMEDIATELY UPON ITS PASSAGE/i;
      if (!datePattern.test(section5Text) && !immediatePattern.test(section5Text)) {
        errors.push('SECTION 5 must include a date (e.g., "FY 2024", "Fiscal Year 2024", "July 1, 2024", or "July 1st, 2024") or the phrase "immediately upon its passage".');
      }
    } else {
      errors.push('Missing SECTION 5 content.');
    }
    // Check SECTION 6 nullification (case sensitive)
    const section6Match = body.match(/SECTION 6\.[\s\S]*/);
    if (section6Match) {
      const section6Text = section6Match[0];
      // Extract content after "SECTION 6." and check if it starts with "All"
      const section6Content = section6Text.replace(/^SECTION 6\.\s*/, '').trim();
      if (!section6Content.startsWith('All')) {
        errors.push('SECTION 6 content must start with "All"');
      }
    } else {
      errors.push('Missing SECTION 6 content.');
    }
  } else if (type === 'resolution') {
    // At least one WHEREAS, clause (case sensitive)
    const whereasRegex = /WHEREAS,.*?;/g;
    const allWhereas = [];
    let match;
    while ((match = whereasRegex.exec(body)) !== null) {
      allWhereas.push(match[0]);
    }
    if (allWhereas.length < 1) {
      // Check for lowercase/mixed-case version
      const looseWhereas = body.match(/whereas,.*?;/i);
      if (looseWhereas) {
        errors.push(`Clause '${looseWhereas[0]}' is not in the correct format. Use 'WHEREAS,' (all caps, with a comma).`);
      } else {
        errors.push('At least one WHEREAS, clause is required.');
      }
    }
    // Final WHEREAS must end with '; now, therefore, be it' (case sensitive)
    const finalWhereasPattern = /WHEREAS,.*?; now, therefore, be it/;
    if (!finalWhereasPattern.test(body)) {
      // Check for lowercase/mixed-case version
      const looseFinal = body.match(/whereas,.*?; now, therefore, be it/i);
      if (looseFinal) {
        errors.push(`Final WHEREAS clause '${looseFinal[0]}' is not in the correct format. Use all caps and exact punctuation: '; now, therefore, be it'.`);
      } else {
        errors.push('The final WHEREAS, clause must end with "; now, therefore, be it".');
      }
    }
    // RESOLVED clause (case sensitive)
    if (!/RESOLVED, That the Congress here assembled/.test(body)) {
      const looseResolved = body.match(/resolved, that the congress here assembled/i);
      if (looseResolved) {
        errors.push(`Clause '${looseResolved[0]}' is not in the correct format. Use 'RESOLVED, That the Congress here assembled' (all caps for RESOLVED, exact case for rest).`);
      } else {
        errors.push('Missing required RESOLVED, That the Congress here assembled clause.');
      }
    }
    // WHEREAS must come before RESOLVED (case sensitive)
    const firstWhereas = body.search(/WHEREAS,/);
    const firstResolved = body.search(/RESOLVED,/);
    if (firstResolved !== -1 && (firstWhereas === -1 || firstWhereas > firstResolved)) {
      errors.push('All WHEREAS, clauses must come before any RESOLVED, clause.');
    }
  } else if (type === 'amendment') {
    // Strict RESOLVED clause (case sensitive)
    const resolvedPattern = /RESOLVED, By two-thirds of the Congress here assembled, that the following article is proposed as an amendment to the Constitution of the United States, which shall be valid to all intents and purposes as part of the Constitution when ratified by the legislatures of three-fourths of the several states within seven years from the date of its submission by the Congress:/;
    if (!resolvedPattern.test(body)) {
      const looseResolved = body.match(/resolved, by two-thirds of the congress here assembled, that the following article is proposed as an amendment to the constitution of the united states, which shall be valid to all intents and purposes as part of the constitution when ratified by the legislatures of three-fourths of the several states within seven years from the date of its submission by the congress:/i);
      if (looseResolved) {
        errors.push(`RESOLVED clause is not in the correct format. Use exact case and punctuation as required.`);
      } else {
        errors.push('Missing or incorrect RESOLVED clause for amendment.');
      }
    }
    // ARTICLE -- (case sensitive)
    if (!/ARTICLE --/.test(body)) {
      const looseArticle = body.match(/article --/i);
      if (looseArticle) {
        errors.push(`ARTICLE header '${looseArticle[0]}' is not in the correct format. Use 'ARTICLE --' (all caps, two hyphens).`);
      } else {
        errors.push('Missing ARTICLE -- header.');
      }
    }
    // SECTION 1: and SECTION 2: in order (accept colon or period, but prefer colon)
    const section1ColonIndex = body.search(/SECTION 1:/);
    const section1PeriodIndex = body.search(/SECTION 1\./);
    const section2ColonIndex = body.search(/SECTION 2:/);
    const section2PeriodIndex = body.search(/SECTION 2\./);
    let section1Index = -1;
    let section2Index = -1;
    if (section1ColonIndex !== -1) {
      section1Index = section1ColonIndex;
    } else if (section1PeriodIndex !== -1) {
      section1Index = section1PeriodIndex;
      errors.push("Section header 'SECTION 1.' is not in the correct format. Use 'SECTION 1:' (all caps, with a colon).")
    } else {
      const looseSec1 = body.match(/section 1[:.]/i);
      if (looseSec1) {
        errors.push(`Section header '${looseSec1[0]}' is not in the correct format. Use 'SECTION 1:' (all caps, with a colon).`);
      } else {
        errors.push('Missing SECTION 1:');
      }
    }
    if (section2ColonIndex !== -1) {
      section2Index = section2ColonIndex;
    } else if (section2PeriodIndex !== -1) {
      section2Index = section2PeriodIndex;
      errors.push("Section header 'SECTION 2.' is not in the correct format. Use 'SECTION 2:' (all caps, with a colon).")
    } else {
      const looseSec2 = body.match(/section 2[:.]/i);
      if (looseSec2) {
        errors.push(`Section header '${looseSec2[0]}' is not in the correct format. Use 'SECTION 2:' (all caps, with a colon).`);
      } else {
        errors.push('Missing SECTION 2:');
      }
    }
    if (section1Index !== -1 && section2Index !== -1 && section1Index > section2Index) {
      errors.push('SECTION 1: must come before SECTION 2:');
    }
    // SECTION 2 enforcement phrase (case sensitive, works for either colon or period)
    let section2Match = body.match(/SECTION 2:(.*)/);
    if (!section2Match) {
      section2Match = body.match(/SECTION 2\.(.*)/);
    }
    if (section2Match) {
      const section2Text = section2Match[1];
      if (!section2Text.includes('The Congress shall have power to enforce this article by appropriate legislation.')) {
        const looseEnforce = section2Text.match(/the congress shall have power to enforce this article by appropriate legislation\.?/i);
        if (looseEnforce) {
          errors.push('Enforcement phrase in SECTION 2 is not in the correct format. Use exact case and punctuation.');
        } else {
          errors.push('SECTION 2 must include "The Congress shall have power to enforce this article by appropriate legislation."');
        }
      }
    } else {
      errors.push('Missing SECTION 2 content.');
    }
  }
  return errors;
}

// Helper: Estimate syllable count for an English word
function countSyllables(rawWord: string): number {
  const word = rawWord.toLowerCase().replace(/[^a-z]/g, '');
  if (!word) return 0;
  if (word.length <= 3) return 1;

  // Strip common silent endings
  const cleaned = word
    .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '')
    .replace(/^y/, '');
  const vowelGroups = cleaned.match(/[aeiouy]{1,2}/g);
  return Math.max(1, vowelGroups ? vowelGroups.length : 1);
}

// Helper: Deterministic Flesch Reading Ease calculation & baseline suggestions
function computeReadability(text: string): { score: number; suggestions: string[] } {
  const normalizedLines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^SECTION\s+\d+[.:]\s*/i, '')
        .replace(/^[A-Z]\.\s+/, '')
        .replace(/^ARTICLE\s+--\s*/i, '')
        .replace(/^(?:WHEREAS|FURTHER RESOLVED|RESOLVED),\s*/i, '')
        .trim()
    )
    .filter(Boolean);

  if (normalizedLines.length === 0) {
    return {
      score: 0,
      suggestions: ['Add more legislative text so readability can be analyzed.'],
    };
  }

  // Protect common abbreviations from splitting sentences
  const joined = normalizedLines
    .join('\n')
    .replace(/\b(U\.S\.A|U\.S|Dr|Mr|Mrs|Ms|Inc|vs|e\.g|i\.e|No|Sec|Dept|Gov|Rep|Sen)\./gi, '$1');

  const rawSentences = joined
    .split(/(?:[.!?]+|\n+|;(?=\s*(?:now,\s*therefore|and\s+be\s+it|$)))/i)
    .map((s) => s.trim())
    .filter((s) => /[a-zA-Z]/.test(s));

  const words = joined.match(/[a-zA-Z]+(?:'[a-zA-Z]+)?/g) || [];
  if (words.length === 0) {
    return {
      score: 0,
      suggestions: ['Add complete sentences so readability can be evaluated.'],
    };
  }

  const sentenceCount = Math.max(1, rawSentences.length);
  const totalSyllables = words.reduce((sum, w) => sum + countSyllables(w), 0);
  const avgSentenceLength = words.length / sentenceCount;
  const avgSyllablesPerWord = totalSyllables / words.length;

  const rawFlesch =
    206.835 - 1.015 * avgSentenceLength - 84.6 * avgSyllablesPerWord;
  const score = Math.round(Math.max(0, Math.min(100, rawFlesch)));

  const suggestions: string[] = [];
  const longSentenceCount = rawSentences.filter(
    (s) => (s.match(/[a-zA-Z]+(?:'[a-zA-Z]+)?/g) || []).length > 30
  ).length;
  const complexWordRatio =
    words.filter((w) => countSyllables(w) >= 3).length / words.length;

  if (avgSentenceLength > 24) {
    suggestions.push(
      `Your sentences average ${Math.round(avgSentenceLength)} words. Breaking long clauses into shorter sub-sections (A., B., C.) will make your legislation easier to follow in debate.`
    );
  }
  if (longSentenceCount > 0) {
    suggestions.push(
      `${longSentenceCount} ${longSentenceCount === 1 ? 'sentence exceeds' : 'sentences exceed'} 30 words—consider splitting dense provisions so speakers can cite them cleanly.`
    );
  }
  if (complexWordRatio > 0.22) {
    suggestions.push(
      `About ${Math.round(complexWordRatio * 100)}% of your words are 3+ syllables. Where possible, use plain, direct legislative phrasing without sacrificing precision.`
    );
  }
  if (suggestions.length === 0) {
    suggestions.push(
      `Average sentence length is ${Math.round(avgSentenceLength)} words with clear wording—well-paced for Congressional Debate delivery.`
    );
  }

  return { score, suggestions };
}

// Helper: Call LanguageTool API for spelling/grammar
// Only check spelling by disabling all non-spelling rules
async function checkSpellingOnly(text: string): Promise<LanguageToolMatch[]> {
  // Only disable categories unrelated to spelling; leave TYPOS enabled
  const params = new URLSearchParams();
  params.append('text', text);
  params.append('language', 'en-US');
  params.append('enabledOnly', 'false');
  // Do NOT disable TYPOS; this is where spelling errors are reported
  params.append('disabledCategories', 'GRAMMAR,STYLE,PUNCTUATION,CASING,CONFUSED_WORDS,REDUNDANCY,SEMANTICS,CLARITY,COMPOUNDING,NONSTANDARD_PHRASES,INCONSISTENCY,INFORMATION,TYPOGRAPHY,WHITESPACE,WORDINESS,NUMBERS,REGEX,OTHER');
  const res = await fetch('https://api.languagetool.org/v2/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.matches || [];
}

// Helper: Call LanguageTool API for full grammar check (all rules enabled)
async function checkGrammarFull(text: string): Promise<LanguageToolMatch[]> {
  const params = new URLSearchParams();
  params.append('text', text);
  params.append('language', 'en-US');
  params.append('enabledOnly', 'false');
  // Do NOT disable any categories; check all grammar, style, spelling, etc.
  const res = await fetch('https://api.languagetool.org/v2/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.matches || [];
}

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for') || 'unknown';
    try {
      await rateLimiter(ip as string);
    } catch {
      console.error('[API] Rate limit exceeded for IP:', ip);
      return NextResponse.json({
        error: "Rate limit exceeded.",
        message: "You have made too many requests. The limit is 5 requests per minute. Please wait a minute and try again. This protects our free AI resources for everyone."
      }, { status: 429 });
    }
    const { text, type, category, number, title } = await req.json()

    if (!text || !type || !category || !number || !title) {
      console.error('[API] Missing required form fields', { text, type, category, number, title });
      return NextResponse.json({ error: "Missing required form fields" }, { status: 400 })
    }

    // Perform the simple, rule-based template checks first
    const templateErrors = checkTemplateErrors(type, text, title)

    // Spelling check (strict spelling only)
    let spellingMatches: LanguageToolMatch[] = [];
    try {
      spellingMatches = await checkSpellingOnly(text);
    } catch (err) {
      console.error('[API] LanguageTool spelling error:', err);
    }
    // Common government, business, and debate acronyms that should be ignored
    const allowedAcronyms = [
      // Government Agencies & Departments
      'USTR', 'CBP', 'HHS', 'FDA', 'EPA', 'DOD', 'DOE', 'DOJ', 'DHS', 'USDA',
      'NASA', 'NOAA', 'OSHA', 'FEMA', 'CIA', 'FBI', 'NSA', 'IRS', 'SSA',
      'ATF', 'DEA', 'ICE', 'TSA', 'USCIS', 'USPS', 'VA', 'CMS', 'CDC',
      'NIH', 'NIST', 'CPSC', 'FTC', 'SEC', 'CFTC', 'FDIC', 'OCC', 'NCUA',
      'SBA', 'GSA', 'OPM', 'OMB', 'CBO', 'GAO', 'USAID', 'ODNI', 'DNI',

      // Legislative & Political
      'GOP', 'DNC', 'RNC', 'PAC', 'SCOTUS', 'POTUS', 'VPOTUS', 'FLOTUS',
      'SOTU', 'NDAA', 'AUMF', 'CRA', 'FOIA', 'ACA', 'DACA', 'DREAM',

      // International Organizations
      'UN', 'NATO', 'EU', 'WHO', 'IMF', 'WTO', 'OECD', 'G7', 'G20',
      'ASEAN', 'OPEC', 'BRICS', 'NAFTA', 'USMCA', 'TPP', 'CPTPP',

      // Business & Economics
      'CEO', 'CFO', 'CTO', 'COO', 'CMO', 'CIO', 'IPO', 'LLC', 'Inc',
      'GDP', 'GNP', 'CPI', 'PPI', 'NYSE', 'NASDAQ', 'S&P', 'DOW',
      'REIT', 'ETF', 'ESG', 'ROI', 'NPV', 'IRR', 'EBITDA', 'P&L',

      // Technology & Internet
      'AI', 'ML', 'IoT', 'VR', 'AR', 'API', 'URL', 'HTTP', 'HTTPS',
      'DNS', 'ISP', 'WiFi', 'GPS', 'USB', 'CPU', 'GPU', 'RAM', 'SSD',
      'IT', 'IP', 'TCP', 'UDP', 'SSL', 'TLS', 'VPN', 'CDN', 'SaaS',

      // Education & Academic
      'GPA', 'SAT', 'ACT', 'AP', 'IB', 'STEM', 'STEAM', 'PhD', 'MBA',
      'BA', 'BS', 'MA', 'MS', 'MD', 'JD', 'LLM', 'EdD', 'PsyD',

      // Healthcare & Medical
      'EMT', 'ICU', 'ER', 'OR', 'MRI', 'CT', 'EKG', 'ECG', 'IV',
      'CPR', 'AED', 'HIPAA', 'PPE', 'WHO', 'AMA', 'RN', 'LPN', 'PA',

      // Military & Defense
      'NATO', 'NORAD', 'CENTCOM', 'PACOM', 'EUCOM', 'AFRICOM', 'SOUTHCOM',
      'JSOC', 'SOCOM', 'STRATCOM', 'CYBERCOM', 'TRANSCOM', 'SPACECOM',
      'USMC', 'USCG', 'USSF', 'ROTC', 'JROTC', 'POW', 'MIA', 'KIA',

      // Environmental & Energy
      'CO2', 'CH4', 'N2O', 'CFC', 'HFC', 'PFC', 'SF6', 'GHG', 'PPM',
      'EPA', 'NEPA', 'ESA', 'CWA', 'CAA', 'RCRA', 'CERCLA', 'TSCA',

      // Debate & Forensics
      'NSDA', 'WACFL', 'NCFL', 'PF', 'LD', 'CX', 'VHSL', 'TOC', 'NDCA',
      'NFL', 'NIETOC', 'NAUDL', 'APDA', 'NPDA', 'CEDA', 'NDT', 'NPTE',

      // Common Abbreviations
      'USA', 'US', 'UK', 'EU', 'USSR', 'UAE', 'UAE', 'PRC', 'ROC',
      'DPRK', 'ROK', 'ASAP', 'FAQ', 'FYI', 'RSVP', 'TBD', 'TBA',
      'ETA', 'EOD', 'COB', 'QA', 'R&D', 'HR', 'PR', 'IT', 'AI'
    ];

    const grammarSpellingErrors = [];
    for (const match of spellingMatches) {
      // Get the flagged word from the text
      const flaggedWord = text.substring(match.offset, match.offset + match.length);

      // Skip if it's a known acronym
      if (allowedAcronyms.includes(flaggedWord.toUpperCase())) {
        continue;
      }

      grammarSpellingErrors.push({
        section: 'Body',
        message: match.message,
        offset: match.offset,
        length: match.length,
        context: match.context,
        replacements: match.replacements,
        rule: match.rule,
        type: match.rule.issueType
      });
    }
    if (grammarSpellingErrors.length >= 30) {
      grammarSpellingErrors.push({
        section: 'Body',
        message: 'Warning: Only the first 30 misspelled words are shown due to API limits. Please correct these and recheck.',
        offset: 0,
        length: 0,
        context: '',
        replacements: [],
        rule: { id: 'TOO_MANY_ERRORS', description: 'API limit' },
        type: 'other',
      });
    }
    // Full grammar check (all rules enabled)
    const spellingSpanKeys = new Set(
      grammarSpellingErrors.map((e) => `${e.offset}:${e.length}`)
    );
    let grammarErrors: Array<{
      section: string;
      message: string;
      offset: number;
      length: number;
      context: LanguageToolMatch['context'];
      replacements: LanguageToolMatch['replacements'];
      rule: LanguageToolMatch['rule'];
      type?: string;
    }> = [];
    try {
      const grammarMatches = await checkGrammarFull(text);
      grammarErrors = grammarMatches
        .filter((match) => {
          // Skip duplicates already reported in spelling errors
          if (spellingSpanKeys.has(`${match.offset}:${match.length}`)) {
            return false;
          }
          // Apply same acronym filter to grammar check
          const flaggedWord = text.substring(match.offset, match.offset + match.length);
          return !allowedAcronyms.includes(flaggedWord.toUpperCase());
        })
        .map((match) => ({
          section: 'Body',
          message: match.message,
          offset: match.offset,
          length: match.length,
          context: match.context,
          replacements: match.replacements,
          rule: match.rule,
          type: match.rule.issueType,
        }));
    } catch (err) {
      console.error('[API] LanguageTool grammar error:', err);
    }

    // Deterministic Flesch Reading Ease baseline (works even if AI is unavailable or template has issues)
    const baselineReadability = computeReadability(text);

    // Gemini API call (runs even if template/spelling errors exist so students still get Readability & AI Tips)
    const prompt = `
      You are an expert debate coach specializing in high school Congressional Debate.
      Your task is to review a piece of legislation (${type}, category: ${category}, title: "${title}") and provide feedback in four specific categories: Grammar, Readability, AI Suggestions, and an Overall Score using a detailed rubric.
      The legislation text is provided below.

      IMPORTANT GUIDELINES:
      - Legislation is never going to be perfect - be reasonable and constructive
      - Do NOT mark names (people, places, organizations) as grammar errors
      - Allow submission when the overall quality score is above 75
      - Focus on structural issues and clarity, not minor formatting preferences
      - Be encouraging while still providing helpful feedback

      Legislation Text:
      ---
      ${text}
      ---

      **Legislation Evaluation Rubric (Grammar Now Explicitly Weighted)**

      Score each bill, resolution, or amendment from 0 to 100. A score of 80 or higher means the draft is *complete and fully functional*; anything below 80 needs revision before debate. Judge five core dimensions—**structure/completeness, clarity of purpose, professional tone, detail/realism, and grammar**—with grammar now treated as a stand-alone factor that can raise or lower a piece within any band. Use the 1's digit (e.g., 83 vs. 84) to capture your gut sense of polish or shakiness inside a band.

      **95–100 (Elite)**
      Reads like a finished congressional submission. Structure is flawless, argument flow is smooth, all key terms are defined, and enforcement/implementation details are specific and realistic. Grammar and mechanics are virtually perfect—no dangling modifiers, tense shifts, or punctuation slip-ups. A 100 is reserved for the rare draft that feels publish-ready.

      **90–94 (Excellent)**
      Fully structured and professional with strong detail and logical enforcement provisions. Language is concise and largely free of filler. Grammar errors are rare, isolated, and never impede comprehension (e.g., one missed article or a stray comma splice). Minor refinements could push it into the top tier.

      **85–89 (Very Good)**
      Solid, debate-ready legislation. All mandatory sections are present, and the intent is clear, but some clauses rely on generic wording or assume background knowledge. Grammar is overall correct, yet you may spot occasional subject-verb mismatch, missing serial comma, or awkward phrasing that momentarily slows the reader. Still clearly functional.

      **80–84 (Bare-Minimum Passing)**
      Complete and coherent—but shows signs of haste. Key ideas are stated, but feasibility analysis or definitions are thin. Grammar issues become noticeable: multiple run-ons, agreement slips, or inconsistent capitalization of defined terms. These drafts work in a pinch but need editing for smoother delivery and stronger credibility.

      **70–79 (Incomplete)**
      Missing at least one critical element—timeline, enforcement clause, or proper formatting—or the wording is unclear enough to raise feasibility doubts. Grammar problems are frequent (e.g., unclear pronoun references, comma splices, tense switching), further muddying intent. Substantial rewriting required.

      **60–69 (Fundamentally Flawed)**
      Structure is patchy or mis-ordered, logic may contradict itself, and many sentences are grammatically broken or ambiguous. Readers struggle to follow who does what or why. Cannot enter debate until overhauled.

      **Below 60 (Unusable)**
      Little resemblance to formal legislation. Sections are missing or mislabeled, ideas are fragmentary, and grammar lapses render passages incomprehensible. Reject outright.

      **Guidance on the 1's Digit**
      Within any band, let grammar finesse (or lack thereof), stylistic smoothness, and overall confidence dictate the final single-digit nudge:

      * A higher digit (e.g., 87 → 89) indicates the draft *almost* reaches the next tier in grammar and flow.
      * A lower digit (e.g., 87 → 85) signals persistent grammatical roughness or clunky turns of phrase that keep it firmly in its current band.

      Apply this rubric consistently so your AI (or human reviewers) rewards drafts that marry airtight structure with clean, professional grammar—hallmarks of legislation that commands respect on the debate floor.

      Please provide your feedback in a structured JSON format. The output MUST be a valid JSON object with the following keys: "grammar", "readability", "aiSuggestions", "overallScore", and "isSubmittable".
      - "grammar": An array of strings, where each string is a specific grammar, spelling, or punctuation suggestion. Be thorough and catch ALL grammar issues including: articles ("a" vs "an"), subject-verb agreement, tense consistency, pronoun agreement, parallel structure, comma usage, capitalization of defined terms, run-on sentences, sentence fragments, and any other grammar conventions that would make legislation look unprofessional. DO NOT flag names (people, places, organizations) as errors. If there are no significant errors, return an empty array.
      - "readability": An object with two keys: "score" (a Flesch Reading Ease score from 0 to 100, where 100 is most readable) and "suggestions" (an array of 2-4 specific, actionable strings advising how to improve clarity, conciseness, and oral readability for debate).
      - "aiSuggestions": An array of 2-5 strings containing higher-level debate coaching feedback. Focus on strengthening the argument, clarifying definitions/enforcement/funding, anticipating opposition attacks, or praising strong provisions. Always include at least 2 constructive or encouraging tips.
      - "overallScore": A number from 0 to 100 based on the detailed rubric above. This should reflect the overall quality considering structure/completeness, clarity of purpose, professional tone, detail/realism, and grammar.
      - "isSubmittable": A boolean value. Set to true if the overallScore is above 75, indicating the legislation is complete and functional for debate.

      Example of a reasonable response format:
      {
        "grammar": [],
        "readability": {
          "score": 65,
          "suggestions": [
            "Consider breaking down complex sentences in Section 2 for better clarity."
          ]
        },
        "aiSuggestions": [
          "Section 2 is present but could be more specific about implementation details.",
          "A sunset clause or clear funding cap could make the legislation more resilient against opposition attacks."
        ],
        "overallScore": 87,
        "isSubmittable": true
      }

      Now, analyze the provided legislation text and return only the JSON object.
    `

    let aiFeedback: GeminiReviewPayload | null = null;
    let geminiError: string | null = null;
    try {
      const { text: aiResponseText } = await generateGeminiText(prompt, { json: true });
      aiFeedback = extractJsonFromText<GeminiReviewPayload>(aiResponseText);
    } catch (err) {
      if (err instanceof GeminiError) {
        geminiError = err.userMessage;
      } else {
        const errMsg = (err instanceof Error ? err.message : String(err)).toLowerCase();
        if (errMsg.includes('503') || errMsg.includes('overloaded')) {
          geminiError = 'AI review service is temporarily overloaded. Please try again in a few minutes.';
        } else {
          geminiError = 'AI review service is temporarily unavailable.';
        }
      }
      console.error('[API] Gemini API or JSON parse error:', err);
    }

    const toStringArray = (val: unknown): string[] =>
      Array.isArray(val)
        ? val
            .map((item) => (typeof item === 'string' ? item.trim() : ''))
            .filter(Boolean)
        : [];

    const aiGrammar = toStringArray(aiFeedback?.grammar);
    const aiReadabilitySuggestions = toStringArray(aiFeedback?.readability?.suggestions);
    const aiSuggestions = toStringArray(aiFeedback?.aiSuggestions);
    const rawOverallScore =
      typeof aiFeedback?.overallScore === 'number' && Number.isFinite(aiFeedback.overallScore)
        ? Math.round(Math.max(0, Math.min(100, aiFeedback.overallScore)))
        : 0;

    const finalReadability = {
      score: baselineReadability.score,
      suggestions:
        aiReadabilitySuggestions.length > 0
          ? aiReadabilitySuggestions
          : baselineReadability.suggestions,
    };

    const hasBlockingErrors =
      templateErrors.length > 0 || grammarSpellingErrors.length > 0;

    // Combine rule-based errors with AI feedback
    const finalFeedback = {
      templateErrors,
      grammarSpellingErrors,
      grammar: grammarErrors,
      aiGrammar,
      readability: finalReadability,
      aiSuggestions,
      isSubmittable: !hasBlockingErrors && !geminiError && rawOverallScore > 75,
      overallScore: rawOverallScore,
      grammarSpellingRateLimited: false,
      aiReviewError: geminiError,
    }

    return NextResponse.json(finalFeedback)
  } catch (error) {
    console.error('[API] Error processing legislation:', error);
    if (error instanceof Error && error.stack) {
      console.error('[API] Stack trace:', error.stack);
    }
    return NextResponse.json({ error: "Failed to process legislation" }, { status: 500 })
  }
}
