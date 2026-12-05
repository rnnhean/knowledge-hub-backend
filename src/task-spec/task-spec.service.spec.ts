import { TaskSpecService } from './task-spec.service';

const base = {
  name: '差旅报销政策',
  description: '回答员工关于差旅报销标准的问题',
  allowedTools: ['search', 'read_document'],
  slots: [{ name: 'city', description: '出差城市', required: true }],
  steps: [
    { id: 'retrieve', tool: 'search', description: '检索报销政策' },
    { id: 'read', tool: 'read_document', description: '阅读命中文档' },
  ],
  guards: { requireCitation: true, refuseWithoutEvidence: true, maxToolCalls: 4 },
};

describe('TaskSpecService', () => {
  const service = new TaskSpecService();

  it('compiles a declarative spec into a policy prompt and plan', () => {
    const result = service.compile(base);
    expect(result.spec.name).toBe('差旅报销政策');
    expect(result.plan).toHaveLength(2);
    expect(result.prompt).toContain('只能使用允许的工具');
    expect(result.prompt).toContain('最终回答必须包含来源引用');
    expect(result.warnings).toEqual([]);
  });

  it('uses the default retrieve/read plan and warns about missing guards', () => {
    const result = service.compile({
      ...base,
      slots: [],
      steps: [],
      guards: { requireCitation: false, refuseWithoutEvidence: false },
    });
    expect(result.plan.map((step) => step.id)).toEqual(['retrieve', 'read']);
    expect(result.warnings).toHaveLength(4);
  });

  it('rejects unknown tools and duplicate step ids', () => {
    expect(() => service.compile({ ...base, allowedTools: ['write_document'] })).toThrow('allowedTools');
    expect(() =>
      service.compile({
        ...base,
        steps: [base.steps[0], { ...base.steps[1], id: base.steps[0].id }],
      }),
    ).toThrow('step id');
  });

  it('rejects missing names and invalid tool budgets', () => {
    expect(() => service.compile({ ...base, name: ' ' })).toThrow('name');
    expect(() => service.compile({ ...base, guards: { ...base.guards, maxToolCalls: 0 } })).toThrow(
      'maxToolCalls',
    );
  });
});
