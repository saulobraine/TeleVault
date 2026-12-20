const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

type JsonRecord = Record<string, unknown>;
type Finding = { severity: 'error' | 'warning'; code: string; screen: string; controlId?: string; message: string };
type ValidationSummary = {
  screens: number;
  controls: number;
  testCases: number;
  specificationStatus: Record<string, number>;
  automationStatus: Record<string, number>;
  unresolvedSpecifications: Array<{ screen: string; controlId: string; status: string; label: string; ambiguities: string[] }>;
  findings: Finding[];
};

const SPEC_STATUSES = new Set(['confirmed', 'partial', 'inferred', 'unknown', 'conflict']);
const AUTOMATION_STATUSES = new Set(['ready', 'blocked', 'manual', 'not-applicable']);
const TEST_TYPES = new Set(['unit', 'integration', 'e2e', 'visual', 'accessibility', 'manual', 'ui', 'functional', 'regression', 'safety']);
const UNRESOLVED = new Set(['inferred', 'unknown', 'conflict']);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasContent(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function hasField(record: JsonRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null;
}

function addCount(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

function validatePrototypeInventory(root: string): ValidationSummary {
  const findings: Finding[] = [];
  const specificationStatus: Record<string, number> = {};
  const automationStatus: Record<string, number> = {};
  const unresolvedSpecifications: ValidationSummary['unresolvedSpecifications'] = [];
  const directories = fs.existsSync(root)
    ? fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
    : [];

  let controls = 0;
  let testCases = 0;

  if (directories.length !== 14) {
    findings.push({ severity: 'error', code: 'SCREEN_COUNT', screen: '*', message: `Esperadas 14 pastas de protótipo; encontradas ${directories.length}.` });
  }

  for (const screen of directories) {
    const file = path.join(root, screen, 'actions.json');
    if (!fs.existsSync(file)) {
      findings.push({ severity: 'error', code: 'MISSING_ACTIONS', screen, message: 'actions.json ausente.' });
      continue;
    }

    let document: unknown;
    try {
      document = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      findings.push({ severity: 'error', code: 'INVALID_JSON', screen, message: `JSON inválido: ${String(error)}` });
      continue;
    }

    if (!isRecord(document) || !Array.isArray(document.controls)) {
      findings.push({ severity: 'error', code: 'INVALID_SCHEMA', screen, message: 'O documento precisa conter o array controls.' });
      continue;
    }

    const items = document.controls;
    if (document.totalControls !== items.length) {
      findings.push({ severity: 'error', code: 'CONTROL_COUNT_MISMATCH', screen, message: `totalControls=${String(document.totalControls)}, controls.length=${items.length}.` });
    }

    const controlIds = new Set<string>();
    const testIds = new Set<string>();

    for (const rawControl of items) {
      controls += 1;
      if (!isRecord(rawControl)) {
        findings.push({ severity: 'error', code: 'INVALID_CONTROL', screen, message: 'Controle não é um objeto JSON.' });
        continue;
      }

      const id = typeof rawControl.id === 'string' ? rawControl.id : '';
      if (!id) findings.push({ severity: 'error', code: 'MISSING_CONTROL_ID', screen, message: 'Controle sem ID.' });
      else if (controlIds.has(id)) findings.push({ severity: 'error', code: 'DUPLICATE_CONTROL_ID', screen, controlId: id, message: 'ID de controle duplicado nesta tela.' });
      else controlIds.add(id);

      const status = typeof rawControl.specificationStatus === 'string' ? rawControl.specificationStatus : 'unset';
      addCount(specificationStatus, status);
      if (UNRESOLVED.has(status)) {
        unresolvedSpecifications.push({
          screen,
          controlId: id,
          status,
          label: typeof rawControl.label === 'string' ? rawControl.label : '(sem rótulo)',
          ambiguities: Array.isArray(rawControl.ambiguities) ? rawControl.ambiguities.filter((item): item is string => typeof item === 'string') : [],
        });
      }
      if (!SPEC_STATUSES.has(status)) {
        findings.push({ severity: 'error', code: 'INVALID_SPEC_STATUS', screen, controlId: id, message: `specificationStatus inválido: ${status}.` });
      }

      const spec = isRecord(rawControl.functionalSpec) ? rawControl.functionalSpec : {};
      for (const field of ['purpose', 'preconditions', 'trigger', 'expectedBehavior', 'stateChanges', 'feedback', 'failureScenarios', 'accessibility', 'testability']) {
        if (!hasField(spec, field)) {
          findings.push({ severity: 'warning', code: 'INCOMPLETE_SPEC_FIELD', screen, controlId: id, message: `functionalSpec.${field} ausente ou vazio.` });
        }
      }

      const evidence = Array.isArray(rawControl.evidence) ? rawControl.evidence : [];
      if (evidence.length === 0) findings.push({ severity: 'error', code: 'MISSING_EVIDENCE', screen, controlId: id, message: 'Controle sem evidência de origem.' });

      const mapping = isRecord(rawControl.productionMapping) ? rawControl.productionMapping : {};
      const mappingStatus = typeof mapping.status === 'string' ? mapping.status : '';
      const hasCodeMapping = hasContent(mapping.module) && hasContent(mapping.method);
      const hasExplicitDisposition = ['implemented', 'not-implemented', 'not-applicable', 'different-entrypoint', 'unresolved'].includes(mappingStatus)
        && typeof mapping.rationale === 'string' && mapping.rationale.trim().length >= 20;
      if (!hasCodeMapping && !hasExplicitDisposition) {
        findings.push({ severity: 'warning', code: 'INCOMPLETE_PRODUCTION_MAPPING', screen, controlId: id, message: 'Mapeamento sem módulo/método ou sem classificação explícita acompanhada de justificativa.' });
      }

      const cases = Array.isArray(rawControl.testCases) ? rawControl.testCases : [];
      if (!Array.isArray(rawControl.testCases)) {
        findings.push({ severity: 'error', code: 'INVALID_TEST_CASES', screen, controlId: id, message: 'testCases deve ser um array.' });
      }
      if (cases.length === 0) {
        findings.push({ severity: 'warning', code: 'NO_TEST_CASE', screen, controlId: id, message: 'Controle sem caso de teste; justificar formalmente se não aplicável.' });
      }

      for (const rawCase of cases) {
        testCases += 1;
        if (!isRecord(rawCase)) {
          findings.push({ severity: 'error', code: 'INVALID_TEST_CASE', screen, controlId: id, message: 'Caso de teste não é um objeto JSON.' });
          continue;
        }

        const testId = typeof rawCase.id === 'string' ? rawCase.id : '';
        if (!testId) findings.push({ severity: 'error', code: 'MISSING_TEST_ID', screen, controlId: id, message: 'Caso de teste sem ID.' });
        else if (testIds.has(testId)) findings.push({ severity: 'error', code: 'DUPLICATE_TEST_ID', screen, controlId: id, message: `ID de teste duplicado nesta tela: ${testId}.` });
        else testIds.add(testId);

        const automation = typeof rawCase.automationStatus === 'string' ? rawCase.automationStatus : 'unset';
        addCount(automationStatus, automation);
        if (!AUTOMATION_STATUSES.has(automation)) {
          findings.push({ severity: 'error', code: 'INVALID_AUTOMATION_STATUS', screen, controlId: id, message: `automationStatus inválido: ${automation}.` });
        }

        const type = typeof rawCase.type === 'string' ? rawCase.type : 'unset';
        if (!TEST_TYPES.has(type)) {
          findings.push({ severity: 'warning', code: 'NONSTANDARD_TEST_TYPE', screen, controlId: id, message: `Tipo de teste precisa ser normalizado: ${type}.` });
        }

        for (const field of ['preconditions', 'steps', 'expectedResults', 'assertions', 'evidence']) {
          if (!hasContent(rawCase[field])) {
            findings.push({ severity: 'warning', code: 'INCOMPLETE_TEST_CASE', screen, controlId: id, message: `Caso ${testId || '(sem ID)'} sem ${field}.` });
          }
        }

        if (automation === 'ready' && UNRESOLVED.has(status)) {
          findings.push({ severity: 'error', code: 'READY_WITH_UNRESOLVED_SPEC', screen, controlId: id, message: `Caso ${testId} está ready, mas a especificação está ${status}.` });
        }
      }
    }
  }

  return { screens: directories.length, controls, testCases, specificationStatus, automationStatus, unresolvedSpecifications, findings };
}

function markdownReport(summary: ValidationSummary): string {
  const errors = summary.findings.filter((finding) => finding.severity === 'error');
  const warnings = summary.findings.filter((finding) => finding.severity === 'warning');
  const lines = [
    '# Validação dos protótipos TeleVault',
    '',
    `Gerado em: ${new Date().toISOString()}`,
    '',
    '## Resumo',
    '',
    `- Telas: ${summary.screens}`,
    `- Controles: ${summary.controls}`,
    `- Casos de teste: ${summary.testCases}`,
    `- Erros bloqueadores: ${errors.length}`,
    `- Alertas de qualidade: ${warnings.length}`,
    '',
    '## Maturidade das especificações',
    '',
    ...Object.entries(summary.specificationStatus).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `- ${key}: ${value}`),
    '',
    '## Status de automação',
    '',
    ...Object.entries(summary.automationStatus).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `- ${key}: ${value}`),
    '',
    '## Pendências',
    '',
    ...summary.findings.map((finding) => `- [${finding.severity.toUpperCase()}] ${finding.code} — ${finding.screen}${finding.controlId ? `/${finding.controlId}` : ''}: ${finding.message}`),
    '',
    `Veredito: ${errors.length > 0 ? 'BLOCKED' : warnings.length > 0 ? 'PASS_WITH_WARNINGS' : 'PASS'}`,
    '',
  ];
  return lines.join('\n');
}

if (require.main === module) {
  const desktopRoot = path.resolve(__dirname, '..');
  const prototypesRoot = path.join(desktopRoot, 'prototypes');
  const outputRoot = path.join(desktopRoot, '.visual');
  const summary = validatePrototypeInventory(prototypesRoot);

  fs.mkdirSync(outputRoot, { recursive: true });
  fs.writeFileSync(path.join(outputRoot, 'prototype-validation.json'), JSON.stringify(summary, null, 2) + '\n');
  fs.writeFileSync(path.join(outputRoot, 'prototype-validation.md'), markdownReport(summary));

  const errors = summary.findings.filter((finding) => finding.severity === 'error');
  const warnings = summary.findings.filter((finding) => finding.severity === 'warning');
  console.log('=== PROTOTYPE VALIDATION ===');
  console.log(`Telas: ${summary.screens} | Controles: ${summary.controls} | Casos: ${summary.testCases}`);
  console.log(`Erros: ${errors.length} | Alertas: ${warnings.length}`);
  console.log(`Especificações: ${JSON.stringify(summary.specificationStatus)}`);
  console.log(`Automação: ${JSON.stringify(summary.automationStatus)}`);
  console.log(`Relatórios: ${path.join(outputRoot, 'prototype-validation.md')}`);
  console.log(`Veredito: ${errors.length ? 'BLOCKED' : warnings.length ? 'PASS_WITH_WARNINGS' : 'PASS'}`);
  if (errors.length > 0) process.exitCode = 1;
}

module.exports = { validatePrototypeInventory };

export {};
