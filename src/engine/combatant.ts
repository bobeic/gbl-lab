import type { ChargedMove, FastMove, FormChange, GameData, Move, PokemonType, Species, StatPair } from '../data/types';
import { effectiveness } from '../data/typeChart';
import { GameDataError, StatsError, UnsupportedPokemonError } from '../errors';
import { cpmForLevel } from '../stats/cpm';
import { bestLevelUnderCap, computeCp, computeStats, type Ivs } from '../stats/stats';
import { MEGA_BONUS, SHADOW_ATK, SHADOW_DEF, STAB_MULTIPLIER, SUPER_MEGA_BONUS } from './constants';
import { buffMultiplier, calcDamage } from './damage';

export interface PolicySettings {
  /** 0 never baits, 1 baits selectively, 2 always baits (PvPoke Pokemon.baitShields). */
  readonly baitShields: 0 | 1 | 2;
  readonly optimizeMoveTiming: boolean;
  /** Fast moves only. */
  readonly farmEnergy: boolean;
}

/** One in-battle form of a Pokémon (PvPoke activeFormId); every form shares the Combatant's HP. */
export interface Form {
  readonly id: string;
  readonly types: readonly PokemonType[];
  /** Attack and defense in this form; they differ from the start form's only for Minior Meteor. */
  readonly stats: { readonly atk: number; readonly def: number };
  /** Charged moves in slot order, with this form's move swaps applied. */
  readonly chargedMoves: readonly ChargedMove[];
  /** Stat stages added when the Pokémon enters this form (PvPoke nativeStatBuffs). */
  readonly nativeStatBuffs: StatPair;
  /** The rule in force in this form; a form without its own keeps the previous one (PvPoke Pokemon.js:2482-2484). */
  readonly formChange: FormChange | null;
  /** The move this form fires back when hit by an unshielded charged move (Cramorant's Gulp Missile), else null. */
  readonly gulpMissile: ChargedMove | null;
}

export interface Combatant {
  readonly species: Species;
  /** Types in the start form; during a battle read them through activeCombatant/withForm. */
  readonly types: readonly PokemonType[];
  readonly startFormId: string;
  /** Every form reachable from the start form, keyed by form id (a single entry for most Pokémon). */
  readonly forms: ReadonlyMap<string, Form>;
  readonly ivs: Ivs;
  readonly level: number;
  readonly cp: number;
  readonly stats: { readonly atk: number; readonly def: number; readonly hp: number };
  readonly shadow: boolean;
  readonly fastMove: FastMove;
  readonly chargedMoves: readonly ChargedMove[];
  readonly settings: PolicySettings;
}

export interface CombatantSpec {
  readonly speciesId: string;
  readonly fastMoveId: string;
  readonly chargedMoveIds: readonly string[];
  readonly ivs?: Ivs;
  readonly level?: number;
  readonly cpCap?: number;
  readonly maxLevel?: number;
  readonly settings?: Partial<PolicySettings>;
}

const DEFAULT_SETTINGS: PolicySettings = { baitShields: 1, optimizeMoveTiming: true, farmEnergy: false };

function assertSupported(species: Species, moves: readonly Move[]): void {
  for (const move of moves) {
    if (move.damageMethod !== 'default') throw new UnsupportedPokemonError(`${move.id} uses damage method ${move.damageMethod}`);
    if (move.kind === 'fast' && move.buffs) throw new UnsupportedPokemonError(`${move.id} is a fast move with buffs`);
  }
}

/** Reject a battle-only form (e.g. morpeko_hangry), naming the released form that turns into it. */
function assertNotBattleOnly(gd: GameData, species: Species): void {
  if (species.released) return;
  for (const s of gd.species.values()) {
    if (s.released && s.formChange?.alternativeFormId === species.id) {
      throw new GameDataError(`${species.id} is a battle-only form; use ${s.id}`);
    }
  }
}

/** Moves replaced when entering a form, as PvPoke Pokemon.changeForm hard-codes them (Pokemon.js:2504-2511). */
const FORM_MOVE_SWAPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  morpeko_full_belly: { AURA_WHEEL_DARK: 'AURA_WHEEL_ELECTRIC' },
  morpeko_hangry: { AURA_WHEEL_ELECTRIC: 'AURA_WHEEL_DARK' },
};

/** Gulp Missile per prey form, as PvPoke Battle.useMove hard-codes it (Battle.js:1583-1617). */
const GULP_MISSILES: Readonly<Record<string, string>> = {
  cramorant_gulping: 'GULP_MISSILE_ARROKUDA',
  cramorant_gorging: 'GULP_MISSILE_PIKACHU',
};

function swapMoves(gd: GameData, formId: string, moves: readonly ChargedMove[]): ChargedMove[] {
  const swaps = FORM_MOVE_SWAPS[formId] ?? {};
  return moves.map((m) => {
    const to = swaps[m.id];
    if (to === undefined) return m;
    const move = gd.moves.get(to);
    if (!move || move.kind !== 'charged') throw new GameDataError(`${formId}: swap target ${to} is not a charged move`);
    return move;
  });
}

/** Whether the engine models a rule: Morpeko's switch, Mimikyu's Disguise, Cramorant's Gulp Missile, Minior's shell, or no further change. */
function isSupportedRule(rule: FormChange, startId: string): boolean {
  if (rule.trigger === 'none') return true;
  // PvPoke Battle.js:245-248 and 1643-1671: Minior Core starts the battle as Meteor and turns back below half HP
  if (rule.trigger === 'battle_start') return rule.alternativeFormId !== null && rule.alternativeFormId !== 'variable';
  if (rule.trigger === 'hp') return rule.amount !== null && rule.alternativeFormId !== null && rule.alternativeFormId !== 'variable';
  if (rule.trigger === 'charged_move') {
    if (rule.moveId === 'ANY' && rule.moveIds === null && rule.alternativeFormId !== 'variable') return true;
    // PvPoke Battle.js:1547-1575: Cramorant catches prey after Dive/Surf ('variable' resolves by HP)
    if (rule.alternativeFormId === 'variable') return rule.moveIds !== null && startId === 'cramorant';
    // Gulping/gorging: firing Gulp Missile turns it back into cramorant
    return rule.moveId !== 'ANY' && rule.moveId !== null && rule.moveIds === null && rule.alternativeFormId === 'cramorant';
  }
  return rule.trigger === 'charged_move_damage' && rule.effect === 'protect';
}

/** A form's level from the start form's, by PvPoke's fitted formulas (Pokemon.getFormStats, Pokemon.js:2553-2564). */
const FORM_LEVELS: Readonly<Record<string, (level: number, cap: number) => number>> = {
  minior_meteor: (level, cap) => (cap === 1500 ? Math.floor((47 * level / 25 + 1) * 2) / 2
    : cap === 2500 ? Math.floor((73 * level / 50 + 26 / 25) * 2) / 2 : level),
};

type FormStats = (form: Species) => Form['stats'];

/** Attack and defense in another form, as PvPoke Pokemon.getFormStats (Pokemon.js:2520-2588); HP never changes. */
function formStatsFor(start: Species, startStats: Form['stats'], ivs: Ivs, level: number, cap: number): FormStats {
  return (form) => {
    const b = form.base;
    if (b.atk === start.base.atk && b.def === start.base.def && b.hp === start.base.hp) return startStats;
    const toLevel = FORM_LEVELS[form.id];
    // Aegislash also needs this, with its own level rules.
    if (!toLevel) throw new UnsupportedPokemonError(`${start.id}: form ${form.id} has different base stats; not modelled yet`);
    // PvPoke drops a whole level until the form fits the cap; its half-level step only applies when entering Minior Core,
    // which returns to the start level and always fits.
    let formLevel = Math.min(toLevel(level, cap), 55);
    while (computeCp(b, ivs, cpmForLevel(formLevel)) > cap) formLevel -= 1;
    const cpm = cpmForLevel(formLevel);
    return { atk: cpm * (b.atk + ivs.atk), def: cpm * (b.def + ivs.def) };
  };
}

/** Follow alternativeFormId from the start form and build every reachable form, rejecting what is not modelled. */
function buildForms(gd: GameData, start: Species, startMoves: readonly ChargedMove[], statsOf: FormStats): Map<string, Form> {
  const forms = new Map<string, Form>();
  const work: { species: Species; moves: readonly ChargedMove[]; rule: FormChange | null }[] = [{ species: start, moves: startMoves, rule: start.formChange }];
  for (let item = work.pop(); item; item = work.pop()) {
    const { species, moves, rule } = item;
    if (forms.has(species.id)) continue;
    if (rule && !isSupportedRule(rule, start.id)) {
      throw new UnsupportedPokemonError(`${start.id}: form change (${rule.trigger} -> ${rule.alternativeFormId ?? 'none'}) is not modelled yet`);
    }
    const stats = statsOf(species);
    const gulpId = GULP_MISSILES[species.id];
    const gulp = gulpId === undefined ? null : gd.moves.get(gulpId);
    if (gulp === undefined || (gulp !== null && gulp.kind !== 'charged')) throw new GameDataError(`${species.id}: Gulp Missile ${gulpId} is not a charged move`);
    forms.set(species.id, { id: species.id, types: species.types, stats, chargedMoves: moves, nativeStatBuffs: species.nativeStatBuffs, formChange: rule, gulpMissile: gulp });
    const target = rule && rule.trigger !== 'none' ? rule.alternativeFormId : null;
    const nextIds = target === 'variable' ? ['cramorant_gulping', 'cramorant_gorging'] : target === null ? [] : [target];
    for (const nextId of nextIds) {
      if (forms.has(nextId)) continue;
      const next = gd.species.get(nextId);
      if (!next) throw new GameDataError(`${species.id}: form change target ${nextId} is not a known species`);
      work.push({ species: next, moves: swapMoves(gd, nextId, moves), rule: next.formChange ?? rule });
    }
  }
  return forms;
}

function resolveMove(gd: GameData, species: Species, id: string, kind: 'fast'): FastMove;
function resolveMove(gd: GameData, species: Species, id: string, kind: 'charged'): ChargedMove;
function resolveMove(gd: GameData, species: Species, id: string, kind: 'fast' | 'charged'): Move {
  const move = gd.moves.get(id);
  if (!move) throw new GameDataError(`${species.id}: unknown move ${id}`);
  if (move.kind !== kind) throw new GameDataError(`${species.id}: ${kind} move ${id} is not a ${kind} move`);
  return move;
}

function resolveLevel(species: Species, spec: CombatantSpec, ivs: Ivs, cap: number, maxLevel: number): number {
  if (spec.level !== undefined) {
    if (spec.level > maxLevel) throw new StatsError(`Level ${spec.level} exceeds max level ${maxLevel}`);
    return spec.level;
  }
  if (!spec.ivs && cap === 1500) return species.defaultIvsGreat.level;
  const level = bestLevelUnderCap(species.base, ivs, cap, maxLevel);
  if (level === null) throw new StatsError(`${species.id} ${ivs.atk}/${ivs.def}/${ivs.hp} cannot fit under ${cap} CP`);
  return level;
}

/** Build a battle-ready Pokémon from a species, moves and optional IVs/level. */
export function buildCombatant(gd: GameData, spec: CombatantSpec): Combatant {
  const species = gd.species.get(spec.speciesId);
  if (!species) throw new GameDataError(`Unknown species ${spec.speciesId}`);
  assertNotBattleOnly(gd, species);

  if (!species.fastMoveIds.includes(spec.fastMoveId)) {
    throw new GameDataError(`${species.id} cannot learn fast move ${spec.fastMoveId}`);
  }
  if (spec.chargedMoveIds.length < 1 || spec.chargedMoveIds.length > 3) {
    throw new GameDataError(`${species.id} needs one to three charged moves, got ${spec.chargedMoveIds.length}`);
  }
  if (new Set(spec.chargedMoveIds).size !== spec.chargedMoveIds.length) {
    throw new GameDataError(`${species.id} cannot equip the same charged move twice (${spec.chargedMoveIds.join(', ')})`);
  }
  // PvPoke Pokemon.selectMove: up to two moves from the charged pool, then the third slot only from the extra (mega move) pool.
  // An empty second slot is just skipped (Pokemon.js:729-733), so [charged, mega] is allowed.
  const last = spec.chargedMoveIds.length - 1;
  spec.chargedMoveIds.forEach((id, slot) => {
    const asMega = slot === last && slot > 0 && species.extraChargedMoveIds.includes(id);
    if (!asMega && (slot > 1 || !species.chargedMoveIds.includes(id))) throw new GameDataError(`${species.id} cannot learn charged move ${id}${slot > 1 ? ' as its third (mega) move' : ''}`);
  });
  const fastMove = resolveMove(gd, species, spec.fastMoveId, 'fast');
  const chargedMoves = spec.chargedMoveIds.map((id) => resolveMove(gd, species, id, 'charged'));
  assertSupported(species, [fastMove, ...chargedMoves]);

  const cap = spec.cpCap ?? 1500;
  const maxLevel = spec.maxLevel ?? 50;
  const d = species.defaultIvsGreat;
  const ivs = spec.ivs ?? (cap === 1500 ? { atk: d.atk, def: d.def, hp: d.hp } : { atk: 15, def: 15, hp: 15 });
  const level = resolveLevel(species, spec, ivs, cap, maxLevel);
  const stats = computeStats(species.base, ivs, level, species.dex);
  if (stats.cp > cap) throw new StatsError(`${species.id} at level ${level} is ${stats.cp} CP, over the ${cap} cap`);
  const forms = buildForms(gd, species, chargedMoves, formStatsFor(species, { atk: stats.atk, def: stats.def }, ivs, level, cap));

  return {
    species,
    types: species.types,
    startFormId: species.id,
    forms,
    ivs,
    level,
    cp: stats.cp,
    stats: { atk: stats.atk, def: stats.def, hp: stats.hp },
    shadow: species.tags.includes('shadow'),
    fastMove,
    chargedMoves,
    settings: { ...DEFAULT_SETTINGS, ...spec.settings },
  };
}

/** Return one of the combatant's forms, failing loudly if it has no such form. */
export function formOf(c: Combatant, formId: string): Form {
  const form = c.forms.get(formId);
  if (!form) throw new GameDataError(`${c.species.id} has no form ${formId}`);
  return form;
}

/** Return the combatant as it is in `formId`: that form's types, attack, defense and charged moves, everything else unchanged. */
export function withForm(c: Combatant, formId: string): Combatant {
  if (formId === c.startFormId) return c;
  const form = formOf(c, formId);
  return { ...c, types: form.types, stats: { ...c.stats, atk: form.stats.atk, def: form.stats.def }, chargedMoves: form.chargedMoves };
}

/** Return attack or defense after buff stage and shadow multiplier (PvPoke Pokemon.getEffectiveStat). */
export function effectiveStat(c: Combatant, which: 'atk' | 'def', stage: number, divisor: number): number {
  let multiplier = buffMultiplier(stage, divisor);
  if (c.shadow) multiplier *= which === 'atk' ? SHADOW_ATK : SHADOW_DEF;
  return c.stats[which] * multiplier;
}

/** Compute the damage one use of a move deals given current buff stages. */
export function moveDamage(
  attacker: Combatant, attackerAtkStage: number, defender: Combatant, defenderDefStage: number, move: Move, divisor: number,
): number {
  // PvPoke DamageCalculator.js:71: a share of the target's max HP (Gulp Missile)
  if (move.damageMethod === 'percentMaxHP') return Math.floor((move.power / 100) * defender.stats.hp) + 1;
  const stab = attacker.types.includes(move.type) ? STAB_MULTIPLIER : 1;
  const tags = attacker.species.tags;
  const mega = move.kind === 'charged' && move.megaMove && tags.includes('mega') ? (tags.includes('supermega') ? SUPER_MEGA_BONUS : MEGA_BONUS) : 1;
  return calcDamage(
    move.power,
    stab,
    effectiveStat(attacker, 'atk', attackerAtkStage, divisor),
    effectiveStat(defender, 'def', defenderDefStage, divisor),
    effectiveness(move.type, defender.types),
    mega,
  );
}
