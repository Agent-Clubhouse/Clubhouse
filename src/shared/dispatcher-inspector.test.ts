import ts from 'typescript';
import { expect, expectTypeOf, it } from 'vitest';
import type {
  InspectorFile, InspectorFileError, InspectorHelpers, InspectorInstructions, InspectorMemoryAccess,
  InspectorMemoryIndex, InspectorMemoryPage, InspectorRoleSession, InspectorSessions, InspectorSkills,
} from './dispatcher-inspector';

it('keeps the local inspector projections usable by the renderer under strict null checks', () => {
  // Only codes can cross the file error boundary. An unreadable file may have no content.
  expectTypeOf<InspectorFileError>().toEqualTypeOf<
    'link' | 'not_file' | 'too_large' | 'changed' | 'hard_link' | 'outside' | 'unreadable'
  >();
  expectTypeOf<InspectorFile['error']>().toEqualTypeOf<InspectorFileError | undefined>();
  expectTypeOf<InspectorFile['exists']>().toBeBoolean();
  expectTypeOf<InspectorFile['content']>().toEqualTypeOf<string | undefined>();

  // Both roles exist even before either CLI has started. A switch can leave saved and running different.
  expectTypeOf<InspectorSessions>().toEqualTypeOf<Record<'chat' | 'work', InspectorRoleSession>>();
  expectTypeOf<InspectorRoleSession>().toEqualTypeOf<{
    saved: string | null; running: string | null; startedAt: number | null;
  }>();
  type Instruction = InspectorInstructions['files'][number];
  expectTypeOf<Instruction>().toExtend<InspectorFile>();
  expectTypeOf<Instruction['role']>().toEqualTypeOf<'chat' | 'work'>();
  expectTypeOf<Instruction>().toExtend<{ active: boolean; saved: boolean; running: boolean }>();

  // Listings carry metadata even if the other role failed. Content belongs to a separate read.
  expectTypeOf<InspectorSkills['errors']>().toEqualTypeOf<Partial<Record<'chat' | 'work', InspectorFileError>> | undefined>();
  expectTypeOf<InspectorSkills['skills'][number]>().not.toHaveProperty('content');
  expectTypeOf<InspectorMemoryIndex['pages'][number]>().not.toHaveProperty('text');
  expectTypeOf<InspectorMemoryIndex['indexExists']>().toBeBoolean();
  expectTypeOf<InspectorMemoryIndex['pagesTruncated']>().toEqualTypeOf<boolean | undefined>();
  expectTypeOf<InspectorMemoryPage['updated']>().toEqualTypeOf<string | undefined>();

  // A corrupt record differs from a file read failure and counts are still required per entry.
  expectTypeOf<InspectorMemoryAccess['error']>().toEqualTypeOf<InspectorFileError | 'invalid' | undefined>();
  expectTypeOf<InspectorMemoryAccess['sessions']>().toEqualTypeOf<InspectorSessions>();
  type Entry = InspectorMemoryAccess['entries'][number];
  expectTypeOf<Entry>().toExtend<{ reads: number; writes: number }>();
  expectTypeOf<Entry['lastWrite']>().toEqualTypeOf<number | undefined>();

  type Helper = InspectorHelpers['helpers'][number];
  expectTypeOf<Helper['status']>().toEqualTypeOf<'running' | 'sleeping' | 'disposed'>();
  expectTypeOf<InspectorHelpers['helpersTruncated']>().toEqualTypeOf<boolean | undefined>();
  expectTypeOf<Pick<Helper, 'provider' | 'model' | 'effort'>>().toEqualTypeOf<{
    provider: string | null; model: string | null; effort: string | null;
  }>();
  expectTypeOf<Helper['startedAt']>().toEqualTypeOf<number | null>();
  expectTypeOf<Helper['disposedAt']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<Helper['targetProjectPath']>().toEqualTypeOf<string | undefined>();

  // Vitest normally erases these assertions and the project does not enable strictNullChecks.
  // Check this consumer only, so a standalone run catches e.g. loss of a nullable timestamp.
  const program = ts.createProgram([__filename], {
    noEmit: true, strictNullChecks: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, types: ['node'],
  });
  const host = ts.createCompilerHost(program.getCompilerOptions());
  const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(__filename));
  expect(diagnostics.map(diagnostic => ts.formatDiagnostic(diagnostic, host))).toEqual([]);
});
