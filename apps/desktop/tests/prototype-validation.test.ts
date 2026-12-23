const test = require('node:test') as typeof import('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs = require('node:fs') as typeof import('node:fs');
const os = require('node:os') as typeof import('node:os');
const path = require('node:path') as typeof import('node:path');
const { validatePrototypeInventory } = require('../scripts/prototype-validation.js') as {
  validatePrototypeInventory: (root: string) => {
    screens: number;
    controls: number;
    testCases: number;
    unresolvedSpecifications: Array<{ screen: string; controlId: string; status: string; label: string; ambiguities: string[] }>;
    findings: Array<{ severity: string; code: string; screen: string; controlId?: string }>;
  };
};

const screenNames = [
  'arquivos-no-drive', 'auditoria', 'desbloquear-cofre',
  'drive-sync-blocked-empty-states', 'drive-sync-dialog',
  'drive-sync-navigation-f1', 'drive-sync-pane-errors-pause',
  'drive-sync-selective-tree', 'entrar-no-telegram', 'opcoes',
  'registro', 'sincronizar', 'transferencias', 'unidade-montada',
];

function createFixture(
  status = 'confirmed',
  automationStatus = 'ready',
  productionMapping: Record<string, string> = { module: 'renderer/test.ts', method: 'run' },
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-prototypes-'));
  for (const [index, name] of screenNames.entries()) {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    const controls = index === 0 ? [{
      id: 'control-1',
      label: 'Controle de teste',
      specificationStatus: status,
      functionalSpec: {
        purpose: 'Executar uma ação verificável',
        preconditions: ['Aplicação inicializada'],
        trigger: { event: 'click' },
        expectedBehavior: 'A ação é executada',
        stateChanges: ['Estado atualizado'],
        feedback: { type: 'none' },
        failureScenarios: ['Dependência indisponível'],
        accessibility: { role: 'button', accessibleName: 'Controle de teste' },
        testability: { automationId: 'control-1' },
      },
      evidence: [{ source: 'fixture', type: 'PRODUCTION', description: 'Evidência de teste' }],
      productionMapping,
      testCases: [{
        id: 'TC-control-1',
        title: 'Executa a ação',
        type: 'unit',
        priority: 'P1',
        preconditions: ['Aplicação inicializada'],
        steps: ['Acionar controle'],
        expectedResults: ['A ação é executada'],
        assertions: ['A função é chamada uma vez'],
        automationStatus,
        evidence: ['fixture'],
      }],
    }] : [];
    fs.writeFileSync(path.join(directory, 'actions.json'), JSON.stringify({
      screen: name,
      totalControls: controls.length,
      controls,
    }, null, 2));
  }
  return root;
}

test('validador reconhece inventário completo sem pendências estruturais', () => {
  const root = createFixture();
  try {
    const result = validatePrototypeInventory(root);
    assert.equal(result.screens, 14);
    assert.equal(result.controls, 1);
    assert.equal(result.testCases, 1);
    assert.equal(result.findings.filter((finding) => finding.severity === 'error').length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validador bloqueia automação ready quando a especificação está em conflito', () => {
  const root = createFixture('conflict', 'ready');
  try {
    const result = validatePrototypeInventory(root);
    assert.ok(result.findings.some((finding) =>
      finding.code === 'READY_WITH_UNRESOLVED_SPEC' && finding.controlId === 'control-1'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validador aceita especificação não resolvida quando o teste está bloqueado', () => {
  const root = createFixture('conflict', 'blocked');
  try {
    const result = validatePrototypeInventory(root);
    assert.equal(result.findings.filter((finding) => finding.code === 'READY_WITH_UNRESOLVED_SPEC').length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validador aceita disposição explícita de controle ainda não implementado', () => {
  const root = createFixture('confirmed', 'blocked', {
    status: 'not-implemented',
    rationale: 'A superfície existe apenas no protótipo e ainda não possui handler equivalente no renderer.'
  });
  try {
    const result = validatePrototypeInventory(root);
    assert.equal(result.findings.filter((finding) => finding.code === 'INCOMPLETE_PRODUCTION_MAPPING').length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validador exige justificativa para disposição de mapeamento sem código', () => {
  const root = createFixture('confirmed', 'blocked', {
    status: 'not-implemented',
    rationale: 'pendente'
  });
  try {
    const result = validatePrototypeInventory(root);
    assert.ok(result.findings.some((finding) => finding.code === 'INCOMPLETE_PRODUCTION_MAPPING'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relatório identifica a tela, o controle e a ambiguidade de cada especificação não resolvida', () => {
  const root = createFixture('unknown', 'blocked');
  try {
    const result = validatePrototypeInventory(root);
    assert.deepEqual(result.unresolvedSpecifications.map((item) => ({
      screen: item.screen,
      controlId: item.controlId,
      status: item.status,
      label: item.label,
    })), [{
      screen: 'arquivos-no-drive',
      controlId: 'control-1',
      status: 'unknown',
      label: 'Controle de teste',
    }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
