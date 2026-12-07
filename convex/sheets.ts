import { ConvexError, v } from "convex/values";

import {
  forfeitScore,
  scoreFormatOf,
  validateMatchScore,
  type MatchFormat,
  type SetScore,
} from "../lib/rules/score";
import { isForfeitableFrom } from "../lib/rules/match-lifecycle";
import { parisParts } from "../lib/rules/paris-time";
import { sheetTacitDeadline, slotTacitDeadline } from "../lib/rules/tacit";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requireAdmin } from "./authz";
import { assertBracketResultEditable } from "./bracket";
import { licenseStatus, newLicenseCache, statusAt, type LicenseCache } from "./licenses";
import { actorFor, sidesOf, transitionTo } from "./negotiation";
import {
  assessTeamLineup,
  candidateFor,
  newChampionshipCache,
  reinforcementInfo,
} from "./reinforcements";
import { reinforcementQuota, slot as slotShape } from "./schema";

type Ctx = QueryCtx | MutationCtx;

export const MAX_LINEUP_SIZE = 12;

const setScore = v.object({ home: v.number(), away: v.number() });

async function mustGetMatch(ctx: Ctx, matchId: Id<"matches">): Promise<Doc<"matches">> {
  const match = await ctx.db.get(matchId);
  if (match === null) {
    throw new ConvexError("Match inconnu.");
  }
  return match;
}

async function sheetOf(ctx: Ctx, matchId: Id<"matches">) {
  return await ctx.db
    .query("matchSheets")
    .withIndex("by_match", (q) => q.eq("matchId", matchId))
    .unique();
}

/** Format du championnat d'un match : il décide des règles de score. */
async function formatOf(ctx: Ctx, match: Doc<"matches">): Promise<MatchFormat> {
  const championship = await ctx.db.get(match.championshipId);
  if (championship === null) {
    throw new ConvexError("Championnat inconnu.");
  }
  return scoreFormatOf(championship.format);
}

/**
 * Valide le score selon le format du championnat et rend le résultat orienté receveur /
 * visiteur. Un match nul — plateau seulement — n'a pas de vainqueur.
 */
function resultFrom(match: Doc<"matches">, sets: SetScore[], format: MatchFormat) {
  const validation = validateMatchScore(sets, format);
  if (!validation.ok) {
    throw new ConvexError(validation.error.message);
  }
  const { outcome } = validation;
  return {
    winnerTeamId:
      outcome.winner === "draw"
        ? undefined
        : outcome.winner === "home"
          ? match.homeTeamId
          : match.awayTeamId,
    homeSets: outcome.homeSets,
    awaySets: outcome.awaySets,
    homePoints: outcome.homePoints,
    awayPoints: outcome.awayPoints,
  };
}

/**
 * Vérifie une composition.
 *
 * Au plus 12 joueurs, **aucun minimum** : jouer en sous-effectif est un désavantage
 * sportif, pas un motif de forfait. Une composition vide est en revanche refusée : c'est
 * une feuille non remplie.
 *
 * Tout licencié **du club** de l'équipe peut être aligné : un joueur hors de sa feuille
 * verte est un renfort, **signalé** et jamais refusé (ADR-0005). Restent des rejets ce qui
 * n'est pas une question sportive — un joueur d'un autre club, une licence non valide.
 *
 * Chaque joueur doit être **licencié à la date du match**, `playedAt` — et non à l'instant
 * de la saisie. Une feuille transcrite trois jours plus tard ne peut pas rejeter un joueur
 * régulièrement licencié le jour où il a joué, et à l'inverse une licence renouvelée après
 * coup ne régularise pas un match déjà joué.
 */
async function checkLineup(
  ctx: MutationCtx,
  teamId: Id<"teams">,
  playerIds: Id<"players">[],
  label: string,
  playedAt: number,
  licenses: LicenseCache,
) {
  if (playerIds.length === 0) {
    throw new ConvexError(
      `Composition ${label} vide : une feuille non remplie n'est pas un sous-effectif.`,
    );
  }
  if (playerIds.length > MAX_LINEUP_SIZE) {
    throw new ConvexError(
      `Composition ${label} : ${MAX_LINEUP_SIZE} joueurs au maximum sur une feuille de match.`,
    );
  }
  if (new Set(playerIds).size !== playerIds.length) {
    throw new ConvexError(`Composition ${label} : un joueur y figure deux fois.`);
  }
  const team = await ctx.db.get(teamId);
  if (team === null) {
    throw new ConvexError("Équipe inconnue.");
  }
  for (const playerId of playerIds) {
    const player = await ctx.db.get(playerId);
    if (player === null) {
      throw new ConvexError(`Composition ${label} : joueur inconnu.`);
    }
    const who = `${player.firstName} ${player.lastName}`;

    if (player.clubId !== team.clubId) {
      throw new ConvexError(
        `${who} n'est pas licencié au club de ${team.name} : un renfort vient de son ` +
          `propre club (composition ${label}).`,
      );
    }

    const license = await statusAt(ctx, playerId, playedAt, licenses);
    if (!license.isValid) {
      throw new ConvexError(
        license.validUntil === null
          ? `${who} n'a aucune licence : il ne peut pas être aligné (composition ${label}).`
          : `La licence de ${who} ne couvre pas la date du match — elle expirait le ` +
            `${formatLicenseDate(license.validUntil)} (composition ${label}).`,
      );
    }
  }
}

/** Vérifie les deux compositions d'une feuille, et qu'aucun joueur ne figure des deux côtés. */
async function checkLineups(
  ctx: MutationCtx,
  match: Doc<"matches">,
  playedAt: number,
  homeLineup: Id<"players">[],
  awayLineup: Id<"players">[],
) {
  const licenses = newLicenseCache();
  await checkLineup(ctx, match.homeTeamId, homeLineup, "receveur", playedAt, licenses);
  await checkLineup(ctx, match.awayTeamId, awayLineup, "visiteur", playedAt, licenses);
  if (homeLineup.some((playerId) => awayLineup.includes(playerId))) {
    throw new ConvexError(
      "Un même joueur figure dans les deux compositions du match : c'est une erreur de saisie.",
    );
  }
}

/** Réécrit entièrement les compositions d'un match : la feuille est un tout. */
async function writeLineups(
  ctx: MutationCtx,
  match: Doc<"matches">,
  homeLineup: Id<"players">[],
  awayLineup: Id<"players">[],
) {
  const previous = await ctx.db
    .query("lineupEntries")
    .withIndex("by_match", (q) => q.eq("matchId", match._id))
    .collect();
  for (const entry of previous) {
    await ctx.db.delete(entry._id);
  }
  for (const [teamId, lineup] of [
    [match.homeTeamId, homeLineup],
    [match.awayTeamId, awayLineup],
  ] as const) {
    for (const playerId of lineup) {
      await ctx.db.insert("lineupEntries", {
        matchId: match._id,
        matchdayId: match.matchdayId,
        teamId,
        playerId,
      });
    }
  }
}

/** Date en clair dans un message d'erreur : « 9 septembre 2026 », en heure de Paris. */
function formatLicenseDate(at: number): string {
  const { year, month, day } = parisParts(at);
  return `${day}/${String(month).padStart(2, "0")}/${year}`;
}

/**
 * Le créneau où le match s'est joué, celui qui fait foi pour les licences.
 *
 * Un match **confirmé** a son créneau. Un match joué sans que son créneau ait été fixé — arrangé
 * par téléphone, proposition jamais validée — se saisit quand même : la feuille donne alors
 * la date et le lieu, et le visiteur les valide avec elle. Dans tous les cas, le match doit
 * avoir eu lieu.
 */
function playedSlot(
  match: Doc<"matches">,
  given: { at: number; venue: string } | undefined,
): { at: number; venue: string } {
  const unscheduled = match.state === "planned" || match.state === "awaitingSlot";
  let slot = match.slot;
  if (unscheduled) {
    if (given === undefined) {
      throw new ConvexError(
        "Ce match n'a pas de créneau fixé : indiquez la date et le lieu où il s'est joué.",
      );
    }
    const venue = given.venue.trim();
    if (venue === "") {
      throw new ConvexError("Le lieu du match est obligatoire.");
    }
    slot = { at: given.at, venue };
  }
  if (slot === undefined) {
    throw new ConvexError("Ce match n'a pas de créneau : fixez-le d'abord.");
  }
  if (Date.now() < slot.at) {
    throw new ConvexError(
      "Le match n'a pas encore eu lieu : la saisie ouvre à l'heure du créneau.",
    );
  }
  return slot;
}

/**
 * Une négociation encore ouverte n'a plus d'objet une fois le match joué ou tranché : on
 * la clôt. Une demande de report en attente aussi — le report se demande après l'heure du
 * créneau, et le receveur peut saisir la feuille avant que l'adversaire ait répondu.
 */
async function closeNegotiation(
  ctx: MutationCtx,
  match: Doc<"matches">,
): Promise<ClosedNegotiation> {
  const closed: ClosedNegotiation = { proposals: [], postponements: [] };
  const requests = await ctx.db
    .query("postponementRequests")
    .withIndex("by_match", (q) => q.eq("matchId", match._id))
    .collect();
  for (const request of requests.filter((row) => row.status === "pending")) {
    await ctx.db.patch(request._id, { status: "cancelled" });
    closed.postponements.push(request._id);
  }
  if (match.state !== "planned" && match.state !== "awaitingSlot") {
    return closed;
  }
  const proposals = await ctx.db
    .query("slotProposals")
    .withIndex("by_match", (q) => q.eq("matchId", match._id))
    .collect();
  for (const proposal of proposals.filter((row) => row.status === "pending")) {
    await ctx.db.patch(proposal._id, { status: "cancelled" });
    closed.proposals.push(proposal._id);
  }
  if (match.tacitJobId !== undefined) {
    await ctx.scheduler.cancel(match.tacitJobId);
  }
  return closed;
}

/**
 * Ce qu'une clôture de négociation a mis en « annulé ».
 *
 * Seul `forfeit` s'en sert : lui seul peut être défait, et rendre à un match son état
 * d'« en attente de validation du créneau » sans lui rendre la proposition à valider
 * donnerait un état qui ne veut rien dire. Une feuille saisie, elle, ne se défait pas —
 * ses appelants jettent la valeur.
 */
type ClosedNegotiation = {
  proposals: Id<"slotProposals">[];
  postponements: Id<"postponementRequests">[];
};

/**
 * Le receveur transcrit la feuille de match : score par set et compositions des **deux**
 * équipes (ADR-0003). Le visiteur valide ensuite l'ensemble en un seul geste.
 */
export const submit = mutation({
  args: {
    matchId: v.id("matches"),
    sets: v.array(setScore),
    homeLineup: v.array(v.id("players")),
    awayLineup: v.array(v.id("players")),
    /** Date et lieu du match, quand son créneau n'a jamais été fixé. */
    slot: v.optional(slotShape),
  },
  returns: v.object({ tacitDeadline: v.number() }),
  handler: async (ctx, args) => {
    const match = await mustGetMatch(ctx, args.matchId);
    const sides = await sidesOf(ctx, match);
    const to = transitionTo("submitSheet", match.state, actorFor(sides, "home"));

    const format = await formatOf(ctx, match);
    if (format === "plateau") {
      throw new ConvexError(
        "Sur un plateau, c'est l'administrateur qui saisit les résultats.",
      );
    }
    const slot = playedSlot(match, args.slot);

    // Le score est validé avant les compositions : c'est l'erreur la plus fréquente.
    const result = resultFrom(match, args.sets, format);
    await checkLineups(ctx, match, slot.at, args.homeLineup, args.awayLineup);
    await closeNegotiation(ctx, match);

    const deadline = sheetTacitDeadline(Date.now());
    const existing = await sheetOf(ctx, args.matchId);
    let sheetId: Id<"matchSheets">;
    if (existing === null) {
      sheetId = await ctx.db.insert("matchSheets", {
        matchId: args.matchId,
        sets: args.sets,
        submittedBy: sides.user._id,
        status: "pending",
        deadline,
      });
    } else {
      sheetId = existing._id;
      await ctx.db.patch(sheetId, {
        sets: args.sets,
        submittedBy: sides.user._id,
        status: "pending",
        deadline,
        disputeReason: undefined,
      });
    }

    await writeLineups(ctx, match, args.homeLineup, args.awayLineup);

    if (match.tacitJobId !== undefined) {
      await ctx.scheduler.cancel(match.tacitJobId);
    }
    const tacitJobId = await ctx.scheduler.runAt(
      deadline,
      internal.sheets.applyTacitSheet,
      { matchId: args.matchId, sheetId },
    );
    await ctx.db.patch(args.matchId, { state: to, slot, tacitJobId });
    // `result` est calculé ici pour rejeter tout de suite un score impossible, mais n'est
    // écrit qu'à la validation : un match n'entre au classement qu'une fois la feuille
    // acceptée.
    void result;
    return { tacitDeadline: deadline };
  },
});

/** Le visiteur valide la feuille : le match est terminé et entre au classement. */
export const validate = mutation({
  args: { matchId: v.id("matches") },
  returns: v.null(),
  handler: async (ctx, { matchId }) => {
    const match = await mustGetMatch(ctx, matchId);
    const sides = await sidesOf(ctx, match);
    const to = transitionTo("validateSheet", match.state, actorFor(sides, "away"));

    const sheet = await sheetOf(ctx, matchId);
    if (sheet === null || sheet.status !== "pending") {
      throw new ConvexError("Aucune feuille de match en attente.");
    }
    if (sheet.submittedBy === sides.user._id && !sides.isAdmin) {
      throw new ConvexError(
        "Vous ne pouvez pas valider votre propre feuille : elle revient à l'équipe adverse.",
      );
    }

    if (match.tacitJobId !== undefined) {
      await ctx.scheduler.cancel(match.tacitJobId);
    }
    await ctx.db.patch(sheet._id, { status: "validated", deadline: undefined });
    await ctx.db.patch(matchId, {
      state: to,
      result: resultFrom(match, sheet.sets, await formatOf(ctx, match)),
      tacitJobId: undefined,
    });
    return null;
  },
});

/** Le visiteur conteste la feuille : le match passe en litige, l'administrateur tranchera. */
export const dispute = mutation({
  args: { matchId: v.id("matches"), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { matchId, reason }) => {
    const match = await mustGetMatch(ctx, matchId);
    const sides = await sidesOf(ctx, match);
    const to = transitionTo("disputeSheet", match.state, actorFor(sides, "away"));

    const sheet = await sheetOf(ctx, matchId);
    if (sheet === null || sheet.status !== "pending") {
      throw new ConvexError("Aucune feuille de match en attente.");
    }
    if (sheet.submittedBy === sides.user._id && !sides.isAdmin) {
      throw new ConvexError("Vous ne pouvez pas contester votre propre feuille.");
    }
    if (reason.trim() === "") {
      throw new ConvexError("Le motif de contestation est obligatoire.");
    }

    if (match.tacitJobId !== undefined) {
      await ctx.scheduler.cancel(match.tacitJobId);
    }
    await ctx.db.patch(sheet._id, {
      status: "disputed",
      disputeReason: reason.trim(),
      deadline: undefined,
    });
    await ctx.db.patch(matchId, { state: to, tacitJobId: undefined });
    return null;
  },
});

/** Validation tacite de la feuille, à l'échéance programmée. */
export const applyTacitSheet = internalMutation({
  args: { matchId: v.id("matches"), sheetId: v.id("matchSheets") },
  returns: v.null(),
  handler: async (ctx, { matchId, sheetId }) => {
    const match = await ctx.db.get(matchId);
    const sheet = await ctx.db.get(sheetId);
    if (match === null || sheet === null) {
      return null;
    }
    if (
      sheet.matchId !== matchId ||
      sheet.status !== "pending" ||
      match.state !== "awaitingSheet"
    ) {
      return null;
    }
    await ctx.db.patch(sheetId, { status: "validated", deadline: undefined });
    await ctx.db.patch(matchId, {
      state: "completed",
      result: resultFrom(match, sheet.sets, await formatOf(ctx, match)),
      tacitJobId: undefined,
    });
    return null;
  },
});

/** L'administrateur arrête le score d'un match en litige. */
export const settleDispute = mutation({
  args: { matchId: v.id("matches"), sets: v.array(setScore) },
  returns: v.null(),
  handler: async (ctx, { matchId, sets }) => {
    const admin = await requireAdmin(ctx);
    const match = await mustGetMatch(ctx, matchId);
    const to = transitionTo("settleDispute", match.state, "admin");

    const sheet = await sheetOf(ctx, matchId);
    if (sheet === null) {
      throw new ConvexError("Aucune feuille de match à arbitrer.");
    }
    const result = resultFrom(match, sets, await formatOf(ctx, match));
    await ctx.db.patch(sheet._id, {
      sets,
      status: "validated",
      settledBy: admin._id,
      deadline: undefined,
    });
    await ctx.db.patch(matchId, { state: to, result, tacitJobId: undefined });
    return null;
  },
});

/**
 * L'administrateur prononce un forfait.
 *
 * Un match forfait est un match **terminé** portant l'équipe défaillante : le classement
 * n'a aucun cas particulier à connaître. Le score conventionnel est matérialisé (3 sets
 * à 25-0, 2 en plateau), de sorte que les ratios restent comparables entre équipes.
 */
export const forfeit = mutation({
  args: { matchId: v.id("matches"), forfeitingTeamId: v.id("teams") },
  returns: v.null(),
  handler: async (ctx, { matchId, forfeitingTeamId }) => {
    const admin = await requireAdmin(ctx);
    const match = await mustGetMatch(ctx, matchId);
    const to = transitionTo("forfeit", match.state, "admin");

    if (
      forfeitingTeamId !== match.homeTeamId &&
      forfeitingTeamId !== match.awayTeamId
    ) {
      throw new ConvexError("Cette équipe ne joue pas ce match.");
    }
    const homeForfeits = forfeitingTeamId === match.homeTeamId;
    const format = await formatOf(ctx, match);
    const sets = forfeitScore(format).map((set) =>
      homeForfeits ? { home: set.away, away: set.home } : set,
    );
    const result = resultFrom(match, sets, format);
    const closed = await closeNegotiation(ctx, match);

    if (match.tacitJobId !== undefined) {
      await ctx.scheduler.cancel(match.tacitJobId);
    }
    const existing = await sheetOf(ctx, matchId);
    if (existing === null) {
      await ctx.db.insert("matchSheets", {
        matchId,
        sets,
        submittedBy: admin._id,
        status: "validated",
        settledBy: admin._id,
      });
    } else {
      await ctx.db.patch(existing._id, {
        sets,
        status: "validated",
        settledBy: admin._id,
        deadline: undefined,
      });
    }
    await ctx.db.patch(matchId, {
      state: to,
      result,
      forfeitAgainst: forfeitingTeamId,
      tacitJobId: undefined,
      // Pris sur `match` et `existing`, lus **avant** les écritures ci-dessus : c'est le
      // dernier instant où l'état et la feuille d'origine existent encore.
      forfeitUndo: {
        state: match.state,
        sheet:
          existing === null
            ? undefined
            : {
                sets: existing.sets,
                status: existing.status,
                deadline: existing.deadline,
                disputeReason: existing.disputeReason,
                settledBy: existing.settledBy,
              },
        reopenedProposals: closed.proposals,
        reopenedPostponements: closed.postponements,
      },
    });
    return null;
  },
});

/**
 * L'administrateur **annule** un forfait : le match redevient ce qu'il était avant.
 *
 * Un forfait n'est pas un fait de jeu, c'est une décision — et une décision se retire.
 * Prononcé sur la mauvaise équipe ou le mauvais match, il fausse le classement des deux
 * clubs (0 point pour l'un, 3 pour l'autre, 75-0 dans les ratios) tant qu'on ne l'a pas
 * défait. Ni `correct` ni `record` n'y suffisent : tous deux laissent le match **terminé**
 * sur un score, là où il faut qu'il n'ait rien laissé du tout.
 *
 * L'annulation restaure l'état, la feuille et la négociation consignés par `forfeit` dans
 * `forfeitUndo`, puis efface le résultat, la marque de forfait et l'instantané lui-même.
 * Le match sort du classement sans qu'aucun cas particulier y soit ajouté :
 * `computeStandings` ne lit que les matchs terminés.
 *
 * **Forfaits prononcés avant cette reprise.** Ils n'ont pas d'instantané, et « Terminé
 * 3-0 » ne dit pas d'où l'on venait. Ce qui a survécu au forfait le dit à sa place : le
 * créneau ferme n'est pas effacé. D'où la déduction, dans cet ordre — un créneau ⇒
 * `confirmed`, une proposition encore en attente ⇒ `awaitingSlot`, sinon `planned`. Le
 * repli sur `planned` est le bon même quand le match attendait une validation : depuis
 * que `forfeit` clôt la négociation, la proposition a été annulée, et un « en attente »
 * sans proposition à valider serait un état mort. En revanche, si une composition
 * subsiste, c'est qu'une feuille avait été saisie et que le forfait l'a écrasée : son
 * score est perdu, et l'annulation **refuse** plutôt que d'inventer un match qui n'a pas
 * eu lieu.
 */
export const cancelForfeit = mutation({
  args: { matchId: v.id("matches") },
  returns: v.null(),
  handler: async (ctx, { matchId }) => {
    await requireAdmin(ctx);
    const match = await mustGetMatch(ctx, matchId);
    if (match.forfeitAgainst === undefined) {
      throw new ConvexError("Ce match n'est pas un forfait : il n'y a rien à annuler.");
    }

    const undo = match.forfeitUndo ?? (await deduceForfeitUndo(ctx, match));
    if (!isForfeitableFrom(undo.state)) {
      throw new ConvexError(
        "L'état d'avant le forfait n'est pas un état d'où un forfait pouvait être prononcé.",
      );
    }

    const sheet = await sheetOf(ctx, matchId);
    if (sheet !== null) {
      if (undo.sheet === undefined) {
        // Le forfait avait créé la feuille : elle n'a jamais rien transcrit, elle part
        // avec lui. Aucune composition à supprimer — un forfait n'en aligne pas.
        await ctx.db.delete(sheet._id);
      } else {
        await ctx.db.patch(sheet._id, {
          sets: undo.sheet.sets,
          status: undo.sheet.status,
          deadline: undo.sheet.deadline,
          disputeReason: undo.sheet.disputeReason,
          settledBy: undo.sheet.settledBy,
        });
      }
    }

    for (const proposalId of undo.reopenedProposals) {
      await ctx.db.patch(proposalId, { status: "pending" });
    }
    for (const requestId of undo.reopenedPostponements) {
      await ctx.db.patch(requestId, { status: "pending" });
    }

    // L'échéance tacite d'origine a été annulée par le forfait et ne se rallume pas : la
    // reprogrammer sur sa date initiale validerait à l'instant même un délai entre-temps
    // écoulé. Le visiteur repart donc d'une échéance **fraîche** — c'est le forfait qui
    // lui a mangé son temps de réaction, pas lui.
    const tacitJobId = await rearmTacit(ctx, match, undo.state);

    await ctx.db.patch(matchId, {
      state: undo.state,
      result: undefined,
      forfeitAgainst: undefined,
      forfeitUndo: undefined,
      tacitJobId,
    });
    return null;
  },
});

type ForfeitUndo = NonNullable<Doc<"matches">["forfeitUndo"]>;

/**
 * L'instantané qu'un forfait d'avant la reprise n'a pas laissé, reconstitué à partir de
 * ce qui lui a survécu. Voir `cancelForfeit` pour le raisonnement et sa limite.
 */
async function deduceForfeitUndo(
  ctx: MutationCtx,
  match: Doc<"matches">,
): Promise<ForfeitUndo> {
  const lineup = await ctx.db
    .query("lineupEntries")
    .withIndex("by_match", (q) => q.eq("matchId", match._id))
    .first();
  if (lineup !== null) {
    throw new ConvexError(
      "Ce forfait a remplacé une feuille de match déjà saisie, dont le score n'a pas été " +
        "conservé : l'annuler reviendrait à inventer un résultat. Corrigez plutôt le score " +
        "depuis l'administration du match.",
    );
  }
  const empty = { reopenedProposals: [], reopenedPostponements: [] };
  if (match.slot !== undefined) {
    return { state: "confirmed", ...empty };
  }
  const pending = await pendingProposalOf(ctx, match._id);
  return { state: pending === null ? "planned" : "awaitingSlot", ...empty };
}

async function pendingProposalOf(ctx: MutationCtx, matchId: Id<"matches">) {
  const proposals = await ctx.db
    .query("slotProposals")
    .withIndex("by_match", (q) => q.eq("matchId", matchId))
    .collect();
  return proposals.find((proposal) => proposal.status === "pending") ?? null;
}

/**
 * Reprogramme l'échéance tacite due à l'état restauré, et rend l'identifiant de la tâche.
 *
 * Les états qui n'attendent personne — `planned`, `confirmed`, `disputed` — n'en ont
 * aucune. Un créneau dont l'heure approche, ou qui tombe hors de la fenêtre de sa
 * journée, n'en a pas non plus : `slotTacitDeadline` rend alors `null` et la validation
 * explicite redevient obligatoire, ce qui est exactement la règle qui s'y applique
 * (ADR-0006).
 */
async function rearmTacit(
  ctx: MutationCtx,
  match: Doc<"matches">,
  state: Doc<"matches">["state"],
): Promise<Id<"_scheduled_functions"> | undefined> {
  const now = Date.now();
  if (state === "awaitingSlot") {
    const pending = await pendingProposalOf(ctx, match._id);
    const matchday = await ctx.db.get(match.matchdayId);
    if (pending === null || matchday === null) {
      return undefined;
    }
    const deadline = slotTacitDeadline(now, pending.at, matchday);
    await ctx.db.patch(pending._id, { deadline: deadline ?? undefined });
    if (deadline === null) {
      return undefined;
    }
    return await ctx.scheduler.runAt(deadline, internal.negotiation.applyTacitSlot, {
      matchId: match._id,
      proposalId: pending._id,
    });
  }
  if (state === "awaitingSheet") {
    const sheet = await sheetOf(ctx, match._id);
    if (sheet === null) {
      return undefined;
    }
    const deadline = sheetTacitDeadline(now);
    await ctx.db.patch(sheet._id, { deadline });
    return await ctx.scheduler.runAt(deadline, internal.sheets.applyTacitSheet, {
      matchId: match._id,
      sheetId: sheet._id,
    });
  }
  return undefined;
}

/** L'administrateur corrige la feuille d'un match déjà terminé. */
export const correct = mutation({
  args: { matchId: v.id("matches"), sets: v.array(setScore) },
  returns: v.null(),
  handler: async (ctx, { matchId, sets }) => {
    const admin = await requireAdmin(ctx);
    const match = await mustGetMatch(ctx, matchId);
    if (match.state !== "completed") {
      throw new ConvexError("Seule la feuille d'un match terminé se corrige.");
    }
    const sheet = await sheetOf(ctx, matchId);
    if (sheet === null) {
      throw new ConvexError("Ce match n'a pas de feuille.");
    }
    const result = resultFrom(match, sets, await formatOf(ctx, match));
    await assertBracketResultEditable(ctx, match, result.winnerTeamId);
    await ctx.db.patch(sheet._id, { sets, settledBy: admin._id });
    await ctx.db.patch(matchId, { result, forfeitAgainst: undefined });
    return null;
  },
});

/**
 * L'administrateur saisit lui-même le score et les compositions, et le match est
 * **terminé** d'emblée — ni validation du visiteur, ni échéance tacite.
 *
 * C'est la règle sur un plateau. Ailleurs, c'est son droit : il saisit à la place du
 * receveur, remplace une feuille en attente de validation, ou **corrige** une feuille déjà
 * terminée — score et compositions. Un forfait corrigé en résultat joué cesse d'être un
 * forfait.
 *
 * Les règles de composition sont les mêmes qu'ailleurs : licence à la date du match,
 * joueurs du club, renforts signalés.
 */
export const record = mutation({
  args: {
    matchId: v.id("matches"),
    sets: v.array(setScore),
    homeLineup: v.array(v.id("players")),
    awayLineup: v.array(v.id("players")),
    /** Date et lieu du match, quand son créneau n'a jamais été fixé. */
    slot: v.optional(slotShape),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const admin = await requireAdmin(ctx);
    const match = await mustGetMatch(ctx, args.matchId);
    const format = await formatOf(ctx, match);
    const to = transitionTo("recordResult", match.state, "admin");
    const slot = playedSlot(match, args.slot);

    const result = resultFrom(match, args.sets, format);
    await checkLineups(ctx, match, slot.at, args.homeLineup, args.awayLineup);
    await closeNegotiation(ctx, match);
    if (match.state === "completed") {
      await assertBracketResultEditable(ctx, match, result.winnerTeamId);
    }
    if (match.tacitJobId !== undefined) {
      await ctx.scheduler.cancel(match.tacitJobId);
    }

    const existing = await sheetOf(ctx, args.matchId);
    const sheet = {
      sets: args.sets,
      submittedBy: admin._id,
      status: "validated" as const,
      settledBy: admin._id,
      deadline: undefined,
      disputeReason: undefined,
    };
    if (existing === null) {
      await ctx.db.insert("matchSheets", { matchId: args.matchId, ...sheet });
    } else {
      await ctx.db.patch(existing._id, sheet);
    }
    await writeLineups(ctx, match, args.homeLineup, args.awayLineup);
    await ctx.db.patch(args.matchId, {
      state: to,
      slot,
      result,
      tacitJobId: undefined,
      forfeitAgainst: undefined,
    });
    return null;
  },
});

const lineupPlayer = v.object({
  _id: v.id("players"),
  name: v.string(),
  reinforcement: reinforcementInfo,
});

/**
 * Feuille de match d'un match, compositions incluses, avec la situation de chaque joueur
 * vis-à-vis de sa feuille verte et les **signalements** de renfort.
 *
 * Nominatif, et les signalements relèvent du déroulé administratif : réservé aux
 * responsables des deux équipes et aux administrateurs. Les scores publics passent par
 * `publicResult`, qui ne renvoie aucun signalement.
 */
export const get = query({
  args: { matchId: v.id("matches") },
  returns: v.union(
    v.object({
      sets: v.array(setScore),
      status: v.union(v.literal("pending"), v.literal("validated"), v.literal("disputed")),
      deadline: v.union(v.number(), v.null()),
      disputeReason: v.union(v.string(), v.null()),
      submittedByMe: v.boolean(),
      homeLineup: v.array(lineupPlayer),
      awayLineup: v.array(lineupPlayer),
      quota: v.union(reinforcementQuota, v.null()),
    }),
    v.null(),
  ),
  handler: async (ctx, { matchId }) => {
    const match = await mustGetMatch(ctx, matchId);
    const sides = await sidesOf(ctx, match);
    const sheet = await sheetOf(ctx, matchId);
    if (sheet === null) {
      return null;
    }
    const championship = await ctx.db.get(match.championshipId);
    const entries = await ctx.db
      .query("lineupEntries")
      .withIndex("by_match", (q) => q.eq("matchId", matchId))
      .collect();
    const cache = newChampionshipCache();

    const forTeam = async (teamId: Id<"teams">) => {
      const playerIds = entries
        .filter((entry) => entry.teamId === teamId)
        .map((entry) => entry.playerId);
      const assessed = await assessTeamLineup(ctx, match, teamId, playerIds, cache);
      const rows = await Promise.all(
        playerIds.map(async (playerId) => {
          const player = await ctx.db.get(playerId);
          const assessment = assessed.get(playerId);
          return {
            _id: playerId,
            name: player === null ? "Joueur supprimé" : `${player.firstName} ${player.lastName}`,
            reinforcement: {
              kind: assessment?.kind ?? ("own" as const),
              flags: assessment?.flags ?? [],
              upperMatchNumber: assessment?.upperMatchNumber ?? 0,
              originTeamName: assessment?.originTeamName ?? null,
            },
          };
        }),
      );
      return rows.sort((a, b) => a.name.localeCompare(b.name, "fr"));
    };

    return {
      sets: sheet.sets,
      status: sheet.status,
      deadline: sheet.deadline ?? null,
      disputeReason: sheet.disputeReason ?? null,
      submittedByMe: sheet.submittedBy === sides.user._id,
      homeLineup: await forTeam(match.homeTeamId),
      awayLineup: await forTeam(match.awayTeamId),
      quota: championship?.reinforcementQuota ?? null,
    };
  },
});

/**
 * Les licenciés alignables par une équipe sur un match : **tout son club**, avec pour
 * chacun la licence à la date du match et de quoi le classer comme renfort.
 *
 * L'écran de composition s'en sert pour annoncer les signalements au fil des cases cochées
 * — le classement final dépend de toute la composition (le quota du mixte), il est donc
 * recalculé côté client par la même fonction pure que côté serveur. Convex reste seul juge
 * des rejets, et seul auteur des signalements enregistrés.
 *
 * `previousOnMatchday` : la composition de l'équipe sur son dernier match saisi de la même
 * journée, pour reprendre par défaut celle du plateau.
 */
export const lineupCandidates = query({
  args: {
    matchId: v.id("matches"),
    teamId: v.id("teams"),
    /** Date du match quand son créneau n'est pas fixé : les licences se jugent à elle. */
    at: v.optional(v.number()),
  },
  returns: v.object({
    context: v.object({
      teamId: v.id("teams"),
      level: v.number(),
      quota: v.union(reinforcementQuota, v.null()),
    }),
    players: v.array(
      v.object({
        _id: v.id("players"),
        firstName: v.string(),
        lastName: v.string(),
        license: licenseStatus,
        originTeamId: v.union(v.id("teams"), v.null()),
        originTeamName: v.union(v.string(), v.null()),
        originLevel: v.union(v.number(), v.null()),
        upperMatchesBefore: v.number(),
      }),
    ),
    previousOnMatchday: v.array(v.id("players")),
  }),
  handler: async (ctx, { matchId, teamId, at: givenAt }) => {
    const match = await mustGetMatch(ctx, matchId);
    await sidesOf(ctx, match);
    if (teamId !== match.homeTeamId && teamId !== match.awayTeamId) {
      throw new ConvexError("Cette équipe ne joue pas ce match.");
    }
    const team = await ctx.db.get(teamId);
    const championship = await ctx.db.get(match.championshipId);
    if (team === null || championship === null) {
      throw new ConvexError("Équipe ou championnat inconnu.");
    }

    const players = await ctx.db
      .query("players")
      .withIndex("by_club", (q) => q.eq("clubId", team.clubId))
      .collect();
    const at = match.slot?.at ?? givenAt ?? Date.now();
    const licenses = newLicenseCache();
    const cache = newChampionshipCache();
    const rows = await Promise.all(
      players.map(async (player) => {
        const candidate = await candidateFor(ctx, player._id, championship, match, cache);
        return {
          _id: player._id,
          firstName: player.firstName,
          lastName: player.lastName,
          license: await statusAt(ctx, player._id, at, licenses),
          originTeamId: candidate.originTeamId as Id<"teams"> | null,
          originTeamName: candidate.originTeamName,
          originLevel: candidate.originLevel,
          upperMatchesBefore: candidate.upperMatchesBefore,
        };
      }),
    );

    // Dernière composition de l'équipe sur un autre match de la même journée.
    const sameDay = await ctx.db
      .query("lineupEntries")
      .withIndex("by_matchday", (q) => q.eq("matchdayId", match.matchdayId))
      .collect();
    const ofTeam = sameDay.filter(
      (entry) => entry.teamId === teamId && entry.matchId !== matchId,
    );
    const latestMatchId = ofTeam.reduce<Doc<"lineupEntries"> | null>(
      (latest, entry) =>
        latest === null || entry._creationTime > latest._creationTime ? entry : latest,
      null,
    )?.matchId;
    const previousOnMatchday = ofTeam
      .filter((entry) => entry.matchId === latestMatchId)
      .map((entry) => entry.playerId);

    // Feuille verte d'abord, puis renforts, chacun par ordre alphabétique.
    rows.sort(
      (a, b) =>
        Number(b.originTeamId === teamId) - Number(a.originTeamId === teamId) ||
        a.lastName.localeCompare(b.lastName, "fr") ||
        a.firstName.localeCompare(b.firstName, "fr"),
    );

    return {
      context: {
        teamId,
        level: championship.level,
        quota: championship.reinforcementQuota ?? null,
      },
      players: rows,
      previousOnMatchday,
    };
  },
});

/**
 * Score set par set et compositions d'un match **terminé**, en lecture publique.
 *
 * C'est la seule query publique qui renvoie des noms de personnes physiques : décision
 * assumée, voir [ADR-0004](../docs/adr/0004-feuilles-de-match-publiques.md).
 *
 * Deux restrictions volontaires :
 *
 * - seul un match terminé est exposé — publier un score encore en attente de validation ou
 *   contesté afficherait un résultat susceptible de changer ;
 * - rien du déroulé administratif ne sort ici (motif de contestation, auteur de la saisie,
 *   échéance) : ça reste réservé aux responsables via `sheets.get`.
 */
export const publicResult = query({
  args: { matchId: v.id("matches") },
  returns: v.union(
    v.object({
      sets: v.array(setScore),
      isForfeit: v.boolean(),
      homeLineup: v.array(v.object({ _id: v.id("players"), name: v.string() })),
      awayLineup: v.array(v.object({ _id: v.id("players"), name: v.string() })),
    }),
    v.null(),
  ),
  handler: async (ctx, { matchId }) => {
    const match = await ctx.db.get(matchId);
    if (match === null || match.state !== "completed") {
      return null;
    }
    const sheet = await sheetOf(ctx, matchId);
    if (sheet === null || sheet.status !== "validated") {
      return null;
    }

    const entries = await ctx.db
      .query("lineupEntries")
      .withIndex("by_match", (q) => q.eq("matchId", matchId))
      .collect();
    const named = await Promise.all(
      entries.map(async (entry) => {
        const player = await ctx.db.get(entry.playerId);
        return {
          teamId: entry.teamId,
          _id: entry.playerId,
          name:
            player === null ? "Joueur supprimé" : `${player.firstName} ${player.lastName}`,
        };
      }),
    );
    const forTeam = (teamId: Id<"teams">) =>
      named
        .filter((entry) => entry.teamId === teamId)
        .map(({ _id, name }) => ({ _id, name }))
        .sort((a, b) => a.name.localeCompare(b.name, "fr"));

    return {
      sets: sheet.sets,
      isForfeit: match.forfeitAgainst !== undefined,
      homeLineup: forTeam(match.homeTeamId),
      awayLineup: forTeam(match.awayTeamId),
    };
  },
});
