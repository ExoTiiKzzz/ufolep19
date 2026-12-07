import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Rôle d'un compte. Attribut **unique** : pas de cumul. Les droits d'un responsable
 * sur un match découlent de son rattachement d'équipe, jamais du seul rôle.
 */
export const role = v.union(v.literal("player"), v.literal("manager"), v.literal("admin"));

/** État d'un match. Voir le cycle de vie dans AGENTS.md. */
export const matchState = v.union(
  v.literal("planned"), // Planifié : pas de créneau proposé
  v.literal("awaitingSlot"), // En attente : proposition soumise au visiteur
  v.literal("confirmed"), // Confirmé : créneau ferme
  v.literal("awaitingSheet"), // À valider : feuille soumise au visiteur
  v.literal("disputed"), // Litige : feuille contestée, arbitrage administrateur
  v.literal("completed"), // Terminé : entre au classement
);

/** Créneau : date + heure (un instant) et lieu. */
export const slot = v.object({
  at: v.number(),
  venue: v.string(),
});

/**
 * Sort d'une demande de report. `cancelled` : le match a été joué, ou tranché par un
 * forfait, avant qu'on y réponde — la demande n'a plus d'objet.
 */
/** État d'une feuille de match. */
export const sheetStatus = v.union(
  v.literal("pending"),
  v.literal("validated"),
  v.literal("disputed"),
);

export const postponementStatus = v.union(
  v.literal("pending"),
  v.literal("accepted"),
  v.literal("rejected"),
  v.literal("imposed"),
  v.literal("cancelled"),
);

/**
 * Format d'un championnat : règles de score et de classement. Indépendant du circuit.
 * `standard` : meilleur des 5 sets. `plateau` : 2 sets secs, match nul possible.
 */
export const matchFormat = v.union(
  v.literal("standard"),
  v.literal("plateau"),
  // Tableau de classement intégral, la coupe (ADR-0007) : score du standard, classement à
  // la place obtenue.
  v.literal("tableau"),
);

/**
 * Quota d'un championnat qui admet des renforts venus de niveaux plus forts (le mixte) :
 * au plus `maxPlayers`, et seulement pour compléter la composition à `completeTo`.
 */
export const reinforcementQuota = v.object({
  maxPlayers: v.number(),
  completeTo: v.number(),
});

/** Résultat d'un match terminé, agrégé une fois pour toutes à la clôture. */
export const matchResult = v.object({
  // Absent pour un match nul — possible en plateau seulement (ADR-0005).
  winnerTeamId: v.optional(v.id("teams")),
  homeSets: v.number(),
  awaySets: v.number(),
  homePoints: v.number(),
  awayPoints: v.number(),
});

export default defineSchema({
  ...authTables,

  // Compte : identité de connexion. Reprend la table `users` de Convex Auth, augmentée
  // du rôle, requis. Distinct de la fiche Joueur, qui vit sans compte.
  users: defineTable({
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    email: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.number()),
    isAnonymous: v.optional(v.boolean()),
    role,
    // Rattachement facultatif à une fiche Joueur : un compte peut consulter « ses »
    // matchs, mais une fiche Joueur n'a pas besoin de compte.
    playerId: v.optional(v.id("players")),
    // Compte supprimé : identifiants, adresse et rattachements sont partis, la ligne reste
    // parce que l'historique des matchs y renvoie (qui a proposé, saisi, tranché).
    deletedAt: v.optional(v.number()),
  })
    // Index attendus par Convex Auth.
    .index("email", ["email"])
    .index("phone", ["phone"])
    // Garde-fou du dernier administrateur, et listes filtrées par rôle.
    .index("by_role", ["role"]),

  // Saison : cycle annuel de compétition (ex. « 2025-2026 »). Regroupe les championnats.
  // Une seule saison porte `isCurrent` à un instant donné.
  seasons: defineTable({
    label: v.string(),
    isCurrent: v.boolean(),
  })
    .index("by_label", ["label"])
    .index("by_current", ["isCurrent"]),

  // Club : structure locale. Traverse les saisons. `defaultVenue` préremplit le lieu des
  // créneaux proposés par ses équipes quand elles reçoivent.
  clubs: defineTable({
    name: v.string(),
    defaultVenue: v.string(),
    // Logo du club, stocké dans le File Storage de Convex. Facultatif.
    logoId: v.optional(v.id("_storage")),
  }).index("by_name", ["name"]),

  // Joueur : fiche d'un licencié, rattachée à un club. Traverse les saisons. Existe sans
  // compte utilisateur : c'est une donnée d'effectif, pas un utilisateur.
  //
  // La fiche ne porte **pas** de numéro de licence : un licencié en change au fil des
  // saisons, et l'historique fait partie du modèle. Voir la table `licenses`.
  players: defineTable({
    clubId: v.id("clubs"),
    firstName: v.string(),
    lastName: v.string(),
    // Facultatif. Renseigné, il permet de créer un compte de consultation rattaché à la
    // fiche. Donnée personnelle : jamais renvoyée par une query publique.
    email: v.optional(v.string()),
  })
    .index("by_club", ["clubId"])
    .index("by_email", ["email"]),

  // Licence : un numéro et la période pendant laquelle il autorise à jouer.
  //
  // Un joueur en accumule une par saison, parfois sous un numéro différent : la table est
  // un **historique**, jamais réécrit sur place. Les périodes d'un même joueur ne se
  // chevauchent pas — sinon « la licence du 10 septembre » n'aurait pas de réponse unique —
  // mais elles peuvent laisser un trou, pour le licencié qui s'interrompt une saison.
  licenses: defineTable({
    playerId: v.id("players"),
    number: v.string(),
    validFrom: v.number(),
    // Dernier instant de validité : la fin de la journée, pas son début. Une licence
    // « valable jusqu'au 9 septembre » couvre le 9 au soir, et plus rien le 10.
    validUntil: v.number(),
  })
    .index("by_player", ["playerId"])
    .index("by_number", ["number"]),

  // Circuit : groupe de championnats d'une saison à l'intérieur duquel un joueur ne figure
  // que sur une seule feuille verte. Le circuit principal regroupe D1, D2, D3 et le mixte ;
  // la coupe et le féminin ont chacun le leur.
  circuits: defineTable({
    seasonId: v.id("seasons"),
    name: v.string(),
  }).index("by_season", ["seasonId"]),

  // Championnat : compétition d'une saison, regroupant N équipes engagées. Trois réglages
  // indépendants : son circuit (unicité de la feuille verte), son niveau (sens des
  // renforts, 1 = le plus fort) et son format (règles de score et de classement).
  championships: defineTable({
    seasonId: v.id("seasons"),
    circuitId: v.id("circuits"),
    name: v.string(),
    level: v.number(),
    format: matchFormat,
    reinforcementQuota: v.optional(reinforcementQuota),
  })
    .index("by_season", ["seasonId"])
    .index("by_circuit", ["circuitId"]),

  // Équipe : appartient à un club et à UNE SEULE saison, engagée dans un championnat.
  // `seasonId` est dérivé du championnat à la création, jamais fourni par l'appelant.
  teams: defineTable({
    clubId: v.id("clubs"),
    seasonId: v.id("seasons"),
    championshipId: v.id("championships"),
    name: v.string(),
  })
    .index("by_championship", ["championshipId"])
    .index("by_season", ["seasonId"])
    .index("by_club_and_season", ["clubId", "seasonId"]),

  // Effectif — « feuille verte » dans l'UI : appartenance d'un joueur à une équipe pour la
  // saison. Un joueur figure sur au plus une feuille verte par circuit ; il fixe son niveau
  // d'origine, et aligné ailleurs dans le circuit, il est un renfort.
  rosterEntries: defineTable({
    teamId: v.id("teams"),
    playerId: v.id("players"),
  })
    .index("by_team", ["teamId"])
    .index("by_player", ["playerId"])
    .index("by_team_and_player", ["teamId", "playerId"]),

  // Rattachement d'un compte responsable à une équipe. Un compte peut en gérer plusieurs.
  teamManagers: defineTable({
    teamId: v.id("teams"),
    userId: v.id("users"),
  })
    .index("by_team", ["teamId"])
    .index("by_user", ["userId"])
    .index("by_team_and_user", ["teamId", "userId"]),

  // Journée : regroupement numéroté de matchs, borné par une fenêtre de dates. Le créneau
  // d'un match doit tomber dans cette fenêtre, qui fait office de date butoir.
  matchdays: defineTable({
    championshipId: v.id("championships"),
    number: v.number(),
    windowStart: v.number(),
    windowEnd: v.number(),
    // Plateau : date, heure et salle fixées par l'administrateur, communes à tous les
    // matchs de la journée. Présent si et seulement si le championnat est au format plateau.
    plateau: v.optional(slot),
  })
    .index("by_championship", ["championshipId"])
    .index("by_championship_and_number", ["championshipId", "number"]),

  // Match : rencontre entre un receveur et un visiteur du même championnat.
  matches: defineTable({
    championshipId: v.id("championships"),
    matchdayId: v.id("matchdays"),
    homeTeamId: v.id("teams"),
    awayTeamId: v.id("teams"),
    state: matchState,
    // Créneau ferme, présent dès que l'état est `confirmed` ou au-delà.
    slot: v.optional(slot),
    // Résultat, présent dès que l'état est `completed`.
    result: v.optional(matchResult),
    // Équipe déclarée forfait, le cas échéant.
    forfeitAgainst: v.optional(v.id("teams")),
    // De quoi défaire le forfait : l'état, la feuille et la négociation d'avant. Un
    // forfait est une décision administrative, et une décision se retire — encore
    // faut-il savoir vers quoi revenir. Rien dans le match forfait ne le dit : « Terminé
    // 3-0 » se lit pareil qu'il ait été prononcé sur un match sans créneau ou sur une
    // feuille déjà contestée. Le forfait emporte donc son annulation avec lui. Absent
    // des forfaits prononcés avant cette reprise : `sheets.cancelForfeit` déduit alors
    // ce qu'il peut et refuse le reste.
    forfeitUndo: v.optional(
      v.object({
        state: matchState,
        // Feuille d'avant le forfait. Absente quand le forfait l'a créée : l'annulation
        // la supprime au lieu de la restaurer.
        sheet: v.optional(
          v.object({
            sets: v.array(v.object({ home: v.number(), away: v.number() })),
            status: sheetStatus,
            deadline: v.optional(v.number()),
            disputeReason: v.optional(v.string()),
            settledBy: v.optional(v.id("users")),
          }),
        ),
        // Ce que `closeNegotiation` a clos en prononçant le forfait, à rouvrir. Sans
        // cette liste, un match rendu à « en attente de validation du créneau »
        // n'aurait plus de proposition à valider : un état qui ne veut rien dire.
        reopenedProposals: v.array(v.id("slotProposals")),
        reopenedPostponements: v.array(v.id("postponementRequests")),
      }),
    ),
    // Tâche programmée qui appliquera la validation tacite en cours.
    tacitJobId: v.optional(v.id("_scheduled_functions")),
  })
    .index("by_championship", ["championshipId"])
    .index("by_matchday", ["matchdayId"])
    .index("by_home_team", ["homeTeamId"])
    .index("by_away_team", ["awayTeamId"])
    .index("by_state", ["state"])
    .index("by_championship_and_state", ["championshipId", "state"]),

  // Proposition de créneau, soumise par le receveur. L'historique est append-only :
  // une proposition refusée est conservée.
  slotProposals: defineTable({
    matchId: v.id("matches"),
    at: v.number(),
    venue: v.string(),
    proposedBy: v.id("users"),
    status: v.union(
      v.literal("pending"),
      v.literal("accepted"),
      v.literal("tacit"),
      v.literal("rejected"),
      v.literal("cancelled"),
    ),
    // Échéance de validation tacite. Absente si le créneau est trop proche : la
    // validation explicite du visiteur devient alors obligatoire.
    deadline: v.optional(v.number()),
    respondedAt: v.optional(v.number()),
  }).index("by_match", ["matchId"]),

  // Demande de report d'un match confirmé, avant ou après l'heure du créneau.
  postponementRequests: defineTable({
    matchId: v.id("matches"),
    requestedBy: v.id("users"),
    reason: v.string(),
    status: postponementStatus,
    // Le créneau que le report annule : le match l'efface, la demande le garde pour qu'on
    // lise « reporté, initialement le … ». Absent des demandes antérieures à ce champ.
    previousSlot: v.optional(slot),
  }).index("by_match", ["matchId"]),

  // Feuille de match : score par set et compositions des deux équipes. Unique par match,
  // transcrite par le receveur, validée en bloc par le visiteur.
  matchSheets: defineTable({
    matchId: v.id("matches"),
    sets: v.array(v.object({ home: v.number(), away: v.number() })),
    submittedBy: v.id("users"),
    status: sheetStatus,
    deadline: v.optional(v.number()),
    disputeReason: v.optional(v.string()),
    // Renseigné quand un administrateur arbitre ou corrige la feuille.
    settledBy: v.optional(v.id("users")),
  }).index("by_match", ["matchId"]),

  // Exempt : dans un tableau, une équipe opposée à une place vide pour un tour. Elle gagne
  // par forfait de l'absent ; ce n'est pas un match — ni créneau, ni feuille (ADR-0007).
  byes: defineTable({
    championshipId: v.id("championships"),
    matchdayId: v.id("matchdays"),
    teamId: v.id("teams"),
  })
    .index("by_championship", ["championshipId"])
    .index("by_matchday", ["matchdayId"])
    .index("by_team", ["teamId"]),

  // Composition : un joueur aligné pour une équipe sur un match. `matchdayId` est
  // dénormalisé pour rendre indexable la détection des cumuls sur une même journée.
  lineupEntries: defineTable({
    matchId: v.id("matches"),
    matchdayId: v.id("matchdays"),
    teamId: v.id("teams"),
    playerId: v.id("players"),
  })
    .index("by_match", ["matchId"])
    .index("by_match_and_team", ["matchId", "teamId"])
    .index("by_matchday", ["matchdayId"])
    // Sert aussi, par préfixe, à retrouver tous les matchs d'un joueur : le compteur des
    // matchs joués au-dessus de son niveau.
    .index("by_player_and_matchday", ["playerId", "matchdayId"]),
});
