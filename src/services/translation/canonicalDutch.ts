/**
 * Canonical Dutch translations for Lionel Eersteling's published articles.
 * Enforces executive tone of voice, precise business terminology, and brand styling:
 * - Direct tone: "je" / "jouw" (informal executive address)
 * - Domain terms: "founder(s)", "Founder Mode", "senior hire(s)"
 * - Executive operations: "uitvoering" instead of "executie"
 * - Clean meta titles ending with "| Leaders Performance"
 * - Compelling Google meta descriptions (140-160 chars) without machine translation artifacts
 */

export const CANONICAL_DUTCH_TITLES: Record<string, string> = {
  'the-meeting-ended-nothing-changed': 'De meeting eindigde. Er veranderde niets.',
  'you-dont-need-more-people-better-execution': 'Je hebt geen extra mensen nodig. Je hebt betere uitvoering nodig.',
  'the-company-you-built-cannot-run-the-company-youre-becoming': 'Het bedrijf dat je hebt gebouwd kan het bedrijf dat je aan het worden bent niet leiden',
  'why-your-management-team-keeps-bringing-problems-back-to-you': 'Waarom je managementteam problemen steeds bij jou teruglegt',
  'your-best-clients-may-be-costing-you-money': 'Je beste klanten kosten je wellicht geld',
  'your-revenue-is-growing-why-isnt-your-profit': 'Je omzet groeit. Waarom groeit je winst niet?',
  'i-built-the-company-but-now-i-am-trapped-inside-it': 'Ik bouwde het bedrijf, maar nu zit ik erin vast: Wat er werkelijk gebeurt',
  'why-senior-hires-fail-founder-led-companies-structural-issues': 'Waarom je senior hire blijft falen: Het is niet de persoon, het is de structuur',
  'founder-mode-vs-manager-mode-paul-graham-right-wrong': 'Founder Mode vs Manager Mode: Waarom Paul Graham half gelijk en half ongelijk heeft',
  'scaling-without-chaos-the-structural-work-founders-skip-and-pay-for-later': 'Schalen zonder chaos: Het structurele werk dat founders overslaan en waar ze later voor betalen',
  'what-is-a-founder-intervention-and-why-it-is-not-coaching': 'Wat is een founder-interventie en waarom het geen coaching is',
  'why-success-never-feels-like-enough-for-long': 'Waarom succes nooit lang als genoeg voelt',
  'my-company-growing-less-freedom': 'Mijn bedrijf groeit. Waarom heb ik dan minder vrijheid?',
  'what-if-your-ambition-is-bigger-than-the-ambition-of-the-people-around-you': 'Wat als jouw ambitie groter is dan de ambitie van de mensen om je heen?',
  'founder-ambition-team-alignment': 'Wat als jouw ambitie groter is dan de ambitie van de mensen om je heen?',
  'why-do-i-still-have-to-chase-everything': 'Waarom moet ik nog steeds overal achteraan gaan?',
  'revenue-growing-where-is-the-profit': 'De omzet groeit. Waar blijft de winst?',
  'what-is-founder-dependency-why-not-delegation-problem': 'Wat is founder-afhankelijkheid en waarom het geen delegatieprobleem is',
  'founder-burnout-not-lifestyle-problem-structural-warning-signal': 'Founder burnout is geen lifestyle-probleem, maar een structureel waarschuwingssignaal',
  'founder-bottleneck-what-it-is-causes-fixes': 'De founder bottleneck: Wat het is, waardoor het ontstaat en wat het écht oplost',
};

export const CANONICAL_DUTCH_META_TITLES: Record<string, string> = {
  'the-meeting-ended-nothing-changed': 'De meeting eindigde. Er veranderde niets. | Leaders Performance',
  'you-dont-need-more-people-better-execution': 'Geen extra mensen nodig, maar betere uitvoering | Leaders Performance',
  'the-company-you-built-cannot-run-the-company-youre-becoming': 'Het bedrijf dat je bouwde kan de toekomst niet leiden | Leaders Performance',
  'why-your-management-team-keeps-bringing-problems-back-to-you': 'Waarom je managementteam problemen bij jou teruglegt | Leaders Performance',
  'your-best-clients-may-be-costing-you-money': 'Waarom je grootste klanten je geld kunnen kosten | Leaders Performance',
  'your-revenue-is-growing-why-isnt-your-profit': 'Je omzet groeit. Waarom groeit je winst niet? | Leaders Performance',
  'i-built-the-company-but-now-i-am-trapped-inside-it': 'Vast in je eigen bedrijf: De identiteitsval van founders | Leaders Performance',
  'why-senior-hires-fail-founder-led-companies-structural-issues': 'Waarom senior hires falen in founder-bedrijven | Leaders Performance',
  'founder-mode-vs-manager-mode-paul-graham-right-wrong': 'Founder Mode vs Manager Mode: Schalen zonder micromanagement | Leaders Performance',
  'scaling-without-chaos-the-structural-work-founders-skip-and-pay-for-later': 'Schalen zonder chaos: Structureel werk voor founders | Leaders Performance',
  'what-is-a-founder-intervention-and-why-it-is-not-coaching': 'Wat is een founder-interventie en waarom geen coaching | Leaders Performance',
  'why-success-never-feels-like-enough-for-long': 'Waarom succes nooit lang als genoeg voelt | Leaders Performance',
  'my-company-growing-less-freedom': 'Waarom bedrijfsgroei tot minder founder-vrijheid leidt | Leaders Performance',
  'what-if-your-ambition-is-bigger-than-the-ambition-of-the-people-around-you': 'Founder-ambitie: Overbrug het gat met je team | Leaders Performance',
  'founder-ambition-team-alignment': 'Founder-ambitie en team-alignment | Leaders Performance',
  'why-do-i-still-have-to-chase-everything': 'Waarom moet de founder overal achteraan gaan? | Leaders Performance',
  'revenue-growing-where-is-the-profit': 'De omzet groeit, maar waar blijft de winst? | Leaders Performance',
  'what-is-founder-dependency-why-not-delegation-problem': 'Wat is founder-afhankelijkheid en waarom delegatie faalt | Leaders Performance',
  'founder-burnout-not-lifestyle-problem-structural-warning-signal': 'Founder burnout: Structureel signaal, geen lifestyle-probleem | Leaders Performance',
  'founder-bottleneck-what-it-is-causes-fixes': 'De founder bottleneck: Oorzaken en structurele oplossingen | Leaders Performance',
};

export const CANONICAL_DUTCH_EXCERPTS: Record<string, string> = {
  'the-meeting-ended-nothing-changed':
    'Herken je het patroon waarin leiderschapsoverleggen eindigen met instemming en energie, maar de uitvoering vervolgens uitblijft? Ontdek waarom inspiratie zonder harde operationele cadans en duidelijke verantwoordelijkheid geen verandering brengt.',
  'you-dont-need-more-people-better-execution':
    'Bij stagnerende resultaten of toenemende werkdruk is de eerste reflex van veel leiders om meer personeel aan te trekken. Dit vergroot echter vaak alleen de complexiteit en overhead. Ontdek hoe het stroomlijnen van je operationele executie direct meer capaciteit vrijmaakt.',
  'the-company-you-built-cannot-run-the-company-youre-becoming':
    'De informele werkwijzen en directe founder-betrokkenheid die de initiële groei hebben gebracht, worden bij verdere schaalvergroting de grootste rem op vooruitgang. Leer hoe je tijdig overstapt naar een volwassen besturingsmodel voordat complexiteit de groei verstikt.',
  'why-your-management-team-keeps-bringing-problems-back-to-you':
    'Wanneer managers besluiten escaleren die ze zelf horen op te lossen, ligt de oorzaak zelden bij hun competentie alleen. Begrijp hoe founders onbedoeld afhankelijkheid in stand houden door opwaartse delegatie, en hoe je echt eigenaarschap structureel verankert.',
  'your-best-clients-may-be-costing-you-money':
    'Klanten met de hoogste omzetbijdrage lijken op het eerste gezicht je meest waardevolle relaties. Maar wanneer je rekening houdt met uitzonderingen, custom work en intensief founder-beslag, blijken ze soms verlieslatend. Leer hoe je winstgevendheid per account analyseert.',
  'your-revenue-is-growing-why-isnt-your-profit':
    'Je realiseert recordmaanden, trekt nieuwe klanten aan en breidt het team uit, maar onder de streep blijft er nauwelijks meer over. Dit artikel ontleedt waarom schaalgroei zonder strakke structurele controle je marges uitholt en hoe je winstgevendheid herstelt.',
  'i-built-the-company-but-now-i-am-trapped-inside-it':
    'Wanneer de identiteit en eigenwaarde van een founder volledig samensmelten met de dagelijkse operationele gang van zaken, ontstaat een benauwend gevoel van gevangenschap in het eigen bedrijf. Ontdek hoe je met de RESET Blueprint® structureel afstand en regie herwint.',
  'why-senior-hires-fail-founder-led-companies-structural-issues':
    'Wanneer ervaren senior executives van gevestigde bedrijven falen binnen een founder-geleide organisatie, wijt men dat vaak aan cultuur of instelling. In werkelijkheid ontbreekt het aan structurele rolhelderheid en beslissingsmandaat. Lees hoe je senior hires succesvol integreert.',
  'founder-mode-vs-manager-mode-paul-graham-right-wrong':
    'Ontdek de genuanceerde realiteit van Founder Mode voorbij het essay van Paul Graham. Leer wanneer operationele betrokkenheid omslaat in een bottleneck bij schaalvergroting, en hoe je een structureel besturingsmodel bouwt waarin het oordeel van de founder behouden blijft zonder de groei te blokkeren.',
  'scaling-without-chaos-the-structural-work-founders-skip-and-pay-for-later':
    'Snelgroeiende bedrijven lopen vroeg of laat tegen operationele wrijving en verlies van grip aan. Dit artikel behandelt de essentiële organisatorische fundamenten die founders in de vroege groeifase vaak overslaan, en hoe je die alsnog structureel implementeert.',
  'what-is-a-founder-intervention-and-why-it-is-not-coaching':
    'Een founder-interventie is geen vrijblijvende praatsessie of traditionele coaching; het is een gerichte, diepgaande herinrichting van de besluitvorming, leiderschapsstructuur en operationele cadans van het bedrijf.',
  'why-success-never-feels-like-enough-for-long':
    'Voor ambitieuze ondernemers voelt het behalen van een mijlpaal vaak slechts vluchtig als voldoening. Zodra een doel is bereikt, wordt het direct de nieuwe ondergrens. Ontdek de psychologische en strategische dynamiek achter deze constante drang en hoe je duurzame impact bouwt.',
  'my-company-growing-less-freedom':
    'Veel founders starten een bedrijf om vrijheid te creëren, maar naarmate het succes toeneemt, voelen ze zich vaak bekneld door escalerende operationele complexiteit. Ontdek waarom schaalvergroting paradoxaal genoeg je bewegingsruimte kan verkleinen en hoe je echte vrijheid herwint door robuuste besturingssystemen.',
  'what-if-your-ambition-is-bigger-than-the-ambition-of-the-people-around-you':
    'Ambitieuze founders ervaren regelmatig frustratie wanneer de drive van hun team niet overeenkomt met die van henzelf. Dit artikel verkent hoe leiders visie en ambitie vertalen naar duidelijke beslissingsrechten, prestatieverantwoordelijkheid en een hechte, hoogpresterende organisatie.',
  'founder-ambition-team-alignment':
    'Als de snelheid en standaarden van de founder structureel hoger liggen dan wat het team levert, ontstaat er frictie. Ontdek hoe je de kloof overbrugt door heldere verwachtingen, operationele cadans en systematische follow-through in te voeren.',
  'why-do-i-still-have-to-chase-everything':
    'Als founder zou je je bezig moeten houden met strategie en koers, maar in de praktijk jaag je nog dagelijks op deadlines, updates en openstaande taken. Lees waardoor dit micromanagement-patroon ontstaat en hoe een strak operationeel ritme dit overbodig maakt.',
  'revenue-growing-where-is-the-profit':
    'Omzetgroei maskeert dikwijls sluipende inefficiënties, oplopende overhead en complexiteitskosten, waardoor het uiteindelijke rendement achterblijft. Leer hoe je structurele winstlekken identificeert en strikte financiële en operationele discipline hanteert.',
  'what-is-founder-dependency-why-not-delegation-problem':
    'Founder-afhankelijkheid is een structureel ontwerpprobleem waarbij alle informatiestromen en beslissingen automatisch via de founder lopen. Delegeren lost dit niet op; alleen een herontwerp van beslissingsrechten en accountability creëert een zelfstandig opererende organisatie.',
  'founder-burnout-not-lifestyle-problem-structural-warning-signal':
    'Founder burnout is niet louter oververmoeidheid; het is een cruciaal alarmsignaal dat je bedrijfsontwerp structureel leidt tot uitputting. Dit artikel legt het wezenlijke verschil uit tussen reguliere en executive burnout, en schetst een structurele aanpak om de operationele druk permanent weg te nemen.',
  'founder-bottleneck-what-it-is-causes-fixes':
    'Wanneer alle cruciale beslissingen, klantrelaties en goedkeuringen via de founder blijven lopen, wordt de founder zelf het grootste obstakel voor groei. Ontdek waarom coaching en simpel delegeren hier falen en hoe een herontwerp van autoriteit en informatiestromen het knelpunt definitief oplost.',
};

export const CANONICAL_DUTCH_META_DESCRIPTIONS: Record<string, string> = {
  'the-meeting-ended-nothing-changed':
    'Waarom eindigen managementmeetings vaak met instemming maar verandert er niets? Ontdek hoe je inspiratie vervangt door een strakke operationele cadans en eigenaarschap.',
  'you-dont-need-more-people-better-execution':
    'Meer personeel aannemen vergroot vaak alleen de complexiteit. Ontdek waarom schaalvergroting vraagt om betere operationele uitvoering, cadans en discipline.',
  'the-company-you-built-cannot-run-the-company-youre-becoming':
    'Het bedrijf dat je bouwde kan de toekomst niet leiden. Leer hoe je je operationele model tijdig evolueert voordat toenemende complexiteit de groei remt.',
  'why-your-management-team-keeps-bringing-problems-back-to-you':
    'Waarom legt je managementteam problemen steeds bij jou neer? Ontdek hoe founders onbedoeld afhankelijkheid voeden en hoe je echt eigenaarschap verankert.',
  'your-best-clients-may-be-costing-you-money':
    'Grote klanten lijken lucratief, maar kosten door maatwerk en founder-beslag soms geld. Leer hoe je verborgen operationele kosten en marges per account analyseert.',
  'your-revenue-is-growing-why-isnt-your-profit':
    'Je omzet groeit, maar waarom blijft je winst achter? Ontdek waarom ongecontroleerde groei marges uitholt en hoe je structurele winstgevendheid borgt.',
  'i-built-the-company-but-now-i-am-trapped-inside-it':
    'Vast in je eigen bedrijf? Ontsnap aan de identiteitsval van founders en herwin strategische vrijheid met de structurele aanpak van de RESET Blueprint®.',
  'why-senior-hires-fail-founder-led-companies-structural-issues':
    'Waarom falen ervaren senior hires in founder-geleide bedrijven? Ontdek de structurele oorzaken en hoe je leiderschapstalent met succes integreert.',
  'founder-mode-vs-manager-mode-paul-graham-right-wrong':
    'Ontdek het verschil tussen Founder Mode en Manager Mode. Voorkom operationele bottlenecks en micromanagement met een structureel besturingsmodel voor schaalvergroting.',
  'scaling-without-chaos-the-structural-work-founders-skip-and-pay-for-later':
    'Snelle groei leidt tot chaos wanneer het fundament ontbreekt. Ontdek het structurele werk dat founders moeten uitvoeren om beheerst te schalen zonder frictie.',
  'what-is-a-founder-intervention-and-why-it-is-not-coaching':
    'Wat is een founder-interventie en waarom is het geen coaching? Ontdek deze gerichte herinrichting van besluitvorming, leiderschap en besturingsstructuur.',
  'why-success-never-feels-like-enough-for-long':
    'Waarom voelt succes nooit lang als genoeg? Begrijp de psychologie achter constante ambitie en bouw aan duurzame voldoening en leiderschap.',
  'my-company-growing-less-freedom':
    'Ontdek waarom bedrijfsgroei paradoxaal genoeg leidt tot minder vrijheid voor de founder, en hoe je met robuuste operationele systemen weer regie en rust herwint.',
  'what-if-your-ambition-is-bigger-than-the-ambition-of-the-people-around-you':
    'Wat als jouw ambitie groter is dan die van je team? Leer hoe je ambitie vertaalt naar duidelijke beslissingsrechten, verantwoordelijkheid en team-alignment.',
  'founder-ambition-team-alignment':
    'Wanneer founder-ambitie botst met teamuitvoering ontstaat frictie. Leer hoe je hoge standaarden vertaalt naar meetbare resultaten en team-alignment.',
  'why-do-i-still-have-to-chase-everything':
    'Waarom moet je als founder nog steeds overal achteraan gaan? Doorbreek het micromanagement-patroon met een vast operationeel ritme en eigenaarschap.',
  'revenue-growing-where-is-the-profit':
    'De omzet groeit, maar waar blijft de winst? Spoor structurele winstlekken en verborgen overhead op om je winstgevendheid duurzaam te herstellen.',
  'what-is-founder-dependency-why-not-delegation-problem':
    'Founder-afhankelijkheid is een ontwerpfout, geen delegatieprobleem. Ontdek hoe je beslissingsrechten herontwerpt om je bedrijf zelfstandig te laten draaien.',
  'founder-burnout-not-lifestyle-problem-structural-warning-signal':
    'Founder burnout is geen lifestyle-probleem, maar een structureel signaal dat je bedrijfsontwerp leidt tot overbelasting. Ontdek de structurele oplossing.',
  'founder-bottleneck-what-it-is-causes-fixes':
    'Ontdek waarom founders de grootste bottleneck in hun eigen bedrijf worden en hoe je besluitvorming structureel stroomlijnt om schaalbaar te groeien.',
};
