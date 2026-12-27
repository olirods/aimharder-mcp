import { z } from 'zod';
import { dateSchema } from './classes.js';
import { exerciseIdSchema } from './exercise-records.js';

// Recording a strength result (sets × repetitions at a load), as the AimHarder app does it.
// See docs/aimharder-api.md for the observed request.
const loadSchema = z.number().positive().max(1000).refine(value => Number.isInteger(value * 4), 'Use steps of 0.25 kg.');
export const exerciseResultQuerySchema = z.object({
  exerciseId: exerciseIdSchema.describe('Source exercise ID, for example from find_exercise_1rm.'),
  date: dateSchema.describe('Gym-local date of the result, today or earlier.'),
  sets: z.number().int().min(1).max(20),
  reps: z.number().int().min(1).max(100).describe('Repetitions per set.'),
  loadKg: loadSchema.describe('Load actually lifted, in kilograms.'),
  linkToGym: z.boolean().optional().describe('Record it under the account gym. Default false: no gym, as for training done on your own.'),
}).strict();
export type ExerciseResultQuery = z.infer<typeof exerciseResultQuerySchema>;
const repsSetSchema = z.object({ reps: z.number().int().min(1).max(100),
  loadKg: loadSchema.optional().describe('Load in kilograms. Omit it only for repetitions done with no added load, such as hanging leg raises.') }).strict();
const timedSetSchema = z.object({ seconds: z.number().int().min(1).max(3600) }).strict();
export const workoutSetSchema = z.union([repsSetSchema, timedSetSchema]);
export type WorkoutSet = z.infer<typeof workoutSetSchema>;
export const workoutResultQuerySchema = z.object({
  date: dateSchema.describe('Gym-local date of the workout, today or earlier.'),
  exercises: z.array(z.object({
    exerciseId: exerciseIdSchema.describe('Source exercise ID, for example from find_exercise_1rm.'),
    sets: z.array(workoutSetSchema).min(1).max(20)
      .describe('The sets in the order done. Each is repetitions with a load in kilograms, repetitions alone when done with no added load, or a duration in seconds with no load (holds such as a plank; list each side or hold as its own set).'),
  }).strict()).min(1).max(20),
  linkToGym: exerciseResultQuerySchema.shape.linkToGym,
}).strict();
export type WorkoutResultQuery = z.infer<typeof workoutResultQuerySchema>;
export const exerciseResultExecutionSchema = z.object({
  actionReference: z.string().regex(/^[0-9a-f]{64}$/),
  confirmed: z.literal(true).optional().describe('Set only after the account holder confirmed this exact preview.'),
}).strict();
export type ExerciseResultExecution = z.infer<typeof exerciseResultExecutionSchema>;

export type ExerciseResultPreview = {
  gym: { id: string; name: string; timeZone: string };
  date: string;
  exercise: { sourceExerciseId: number; name: string };
  sets: number; reps: number; loadKg: number;
  linkedToGym: boolean;
  latest1RM: LatestRM;
};
type LatestRM = { value: string; unit: 'kg' | 'lbs' | null; sourceDate: string } | null;

export type WorkoutResultPreview = {
  gym: { id: string; name: string; timeZone: string };
  date: string; linkedToGym: boolean;
  exercises: { exercise: { sourceExerciseId: number; name: string }; sets: WorkoutSet[]; latest1RM: LatestRM }[];
};

type Identity = { platform: string; version: string; versionApp: string };
/** formaReg 4: repetitions (valor1) at a load in kg (valor2). formaReg 3: repetitions with no load. formaReg 1: seconds (valor1) with no load. */
export type ResultRow = { ejerId: number; ejerName: string; formaReg: 4 | 3 | 1; valor1: string[]; valor2: string | null };

/** Box sent for an activity recorded under no gym: empty. Not observed from the app; 0 gave a response that could not be read. */
const noBox = '';

/**
 * One row per run of identical consecutive sets. AimHarder stores differing values in one row but shows it as that many
 * sets of the first value, so app activities list an exercise again when the repetitions, seconds or load change.
 */
export function resultRows(exercises: WorkoutResultPreview['exercises']): ResultRow[] {
  const rows: ResultRow[] = [];
  for (const { exercise, sets } of exercises) {
    let row: ResultRow | undefined;
    for (const set of sets) {
      const [formaReg, count, load] = 'seconds' in set ? [1 as const, set.seconds, null]
        : set.loadKg === undefined ? [3 as const, set.reps, null] : [4 as const, set.reps, String(set.loadKg)];
      const value = String(count);
      if (row?.formaReg !== formaReg || row.valor2 !== load || row.valor1[0] !== value) rows.push(row = { ejerId: exercise.sourceExerciseId, ejerName: exercise.name, formaReg, valor1: [], valor2: load });
      row.valor1.push(value);
    }
  }
  return rows;
}

export const singleExercise = (preview: ExerciseResultPreview): WorkoutResultPreview['exercises'] => [{
  exercise: preview.exercise, latest1RM: preview.latest1RM,
  sets: Array.from({ length: preview.sets }, () => ({ reps: preview.reps, loadKg: preview.loadKg })),
}];

/**
 * Multipart fields sent by the app for one strength block (formaReg 4, kilograms). Rows with no load (timed,
 * formaReg 1, and repetitions, formaReg 3) follow the encoding read back from activities recorded in the app; their save
 * request itself was not observed.
 */
export function resultForm(date: string, rows: ResultRow[], boxId: number | null, identity: Identity) {
  const exercises = rows.map(row => ({
    ejerId: row.ejerId, ejerName: row.ejerName, ejerPic: null, formaReg: row.formaReg,
    valor1: row.valor1, valor2: row.valor2, tipoud: row.formaReg === 4 ? 0 : null, tipoud2: null, wodId: null, tipoWOD: 0, round: null,
  }));
  const block = { type: 6, reps: null, timecap: null, time: null, rondas: null, deleted: false, rx: false, rsel: 0, repsft: 0, sstipo: 1 };
  return {
    selectedDate: date.replaceAll('-', ''), boxLocation: String(boxId ?? noBox), tiempoRegistro: '0',
    ejerRate: JSON.stringify(exercises), TIPOWODs: JSON.stringify([block]), notasWOD: '',
    valueWithMentions: 'null', mentionsCollection: 'null',
    platform: identity.platform, version: identity.version, appVer: identity.versionApp, wodSchedule: '0',
  };
}

const saveResponseSchema = z.object({
  errors: z.array(z.unknown()), errorWODsID: z.array(z.unknown()).optional(), errorWODsType: z.array(z.unknown()).optional(),
  errorEjerID: z.array(z.unknown()).optional(), id: z.unknown().optional(),
});
const activityIdSchema = z.union([z.string().regex(/^[1-9]\d{0,15}$/), z.number().int().positive().safe()]);

/** The app response was observed base64-encoded; plain JSON is also accepted. */
export function parseSaveResponse(text: unknown): { status: 'saved'; activityId: number } | { status: 'rejected' } | { status: 'unknown' } {
  if (typeof text !== 'string') return { status: 'unknown' };
  const candidates = [text.trim()];
  try { candidates.push(Buffer.from(text.trim(), 'base64').toString('utf8')); } catch { /* not base64 */ }
  for (const candidate of candidates) {
    let body: unknown;
    try { body = JSON.parse(candidate); } catch { continue; }
    const parsed = saveResponseSchema.safeParse(body);
    if (!parsed.success) continue;
    const errors = [parsed.data.errors, parsed.data.errorWODsID ?? [], parsed.data.errorWODsType ?? [], parsed.data.errorEjerID ?? []].some(list => list.length);
    if (errors) return { status: 'rejected' };
    // Success needs a valid new activity ID; anything else is not proof of a saved result.
    const id = activityIdSchema.safeParse(parsed.data.id);
    return id.success ? { status: 'saved', activityId: Number(id.data) } : { status: 'unknown' };
  }
  return { status: 'unknown' };
}

export const exerciseResultDeletionQuerySchema = z.object({
  date: dateSchema.describe('Gym-local date of the activity.'),
  activityId: z.number().int().positive().safe().describe('Own activity ID, for example from get_personal_activity or execute_exercise_result.'),
}).strict();
export type ExerciseResultDeletionQuery = z.infer<typeof exerciseResultDeletionQuerySchema>;
export const exerciseResultDeletionExecutionSchema = exerciseResultExecutionSchema;

export type ExerciseResultDeletionPreview = {
  gym: { id: string; name: string; timeZone: string };
  date: string; activityId: number; gymLinked: boolean;
  exercises: { name: string; sourceExerciseId: number | null; sets: string[]; load: string | null }[];
};
