"use client";

import { useMutation, useQuery } from "convex/react";
import { ArrowLeftRight } from "lucide-react";
import type { FunctionReturnType } from "convex/server";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

import { ClubLogo } from "@/components/club-logo";
import { LineupPicker } from "@/components/lineup-picker";
import {
  collectSets,
  emptySetInputs,
  SetScoresInput,
  setInputsFrom,
  type ScoreColumnTeam,
} from "@/components/set-scores-input";
import { SetsTable } from "@/components/sets-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { errorMessage } from "@/lib/errors";
import {
  formatCountdown,
  formatDateTime,
  formatPlateau,
  formatSets,
  formatWindow,
  inputValueFromTimestamp,
  parisTimestampFromInput,
} from "@/lib/format";
import {
  matchdayNoun,
  matchStateLabel,
  matchStateVariant,
  postponementNote,
  postponementStatusLabels,
  proposalStatusLabels,
} from "@/lib/labels";
import { flagMessage, kindLabel, UPPER_LEVEL_MATCH_LIMIT } from "@/lib/rules/reinforcement";
import { forfeitScore, scoreFormatOf, type MatchFormat } from "@/lib/rules/score";
import { isOutsideWindow, outsideWindowMessage } from "@/lib/rules/window";

export default function MatchPage() {
  const matchId = useParams<{ id: string }>().id as Id<"matches">;
  const match = useQuery(api.matches.get, { matchId });
  const account = useQuery(api.users.me);
  // `history` échoue pour qui n'est pas concerné : on ne l'interroge qu'avec un compte.
  const history = useQuery(api.negotiation.history, account ? { matchId } : "skip");
  const sheet = useQuery(api.sheets.get, account ? { matchId } : "skip");
  // Feuille d'un match terminé : score par set et compositions, lisibles sans compte.
  const publicSheet = useQuery(api.sheets.publicResult, { matchId });
  const championship = useQuery(
    api.championships.get,
    match ? { championshipId: match.championshipId } : "skip",
  );
  const format: MatchFormat = scoreFormatOf(championship?.format ?? "standard");
  const isPlateau = format === "plateau";
  // Les licenciés alignables ne sont lus qu'au moment de transcrire la feuille, et par qui
  // en a la main : tout le club, licences jugées à la date du match.
  //
  // L'administrateur saisit directement, à tout stade où une feuille a un sens, et corrige
  // une feuille en attente ou terminée.
  const isAdmin = history?.iAmAdmin === true;
  const correcting =
    isAdmin && (match?.state === "awaitingSheet" || match?.state === "completed");
  // Match joué sans que son créneau ait été fixé : le receveur (ou l'administrateur) saisit
  // quand même la feuille, en donnant la date et le lieu. Saisie repliée par défaut.
  const unscheduled =
    (match?.state === "planned" || match?.state === "awaitingSlot") &&
    !isPlateau &&
    history !== undefined &&
    (history.iAmHome || history.iAmAdmin);
  const [playedEarly, setPlayedEarly] = useState(false);
  const [playedAtInput, setPlayedAtInput] = useState("");
  const [playedVenue, setPlayedVenue] = useState<string | null>(null);
  const playedAt = parisTimestampFromInput(playedAtInput);
  const entering =
    correcting ||
    (unscheduled && playedEarly) ||
    (match?.state === "confirmed" &&
      history !== undefined &&
      (isPlateau ? history.iAmAdmin : history.iAmHome || history.iAmAdmin));
  // Pour corriger les équipes ou la journée d'un match.
  const championshipTeams = useQuery(
    api.teams.listByChampionship,
    isAdmin && match ? { championshipId: match.championshipId } : "skip",
  );
  const championshipDays = useQuery(
    api.matchdays.listByChampionship,
    isAdmin && match ? { championshipId: match.championshipId } : "skip",
  );
  const homeCandidates = useQuery(
    api.sheets.lineupCandidates,
    entering && match
      ? { matchId, teamId: match.homeTeamId, ...(playedAt === null ? {} : { at: playedAt }) }
      : "skip",
  );
  const awayCandidates = useQuery(
    api.sheets.lineupCandidates,
    entering && match
      ? { matchId, teamId: match.awayTeamId, ...(playedAt === null ? {} : { at: playedAt }) }
      : "skip",
  );

  const proposeSlot = useMutation(api.negotiation.proposeSlot);
  const acceptSlot = useMutation(api.negotiation.acceptSlot);
  const rejectSlot = useMutation(api.negotiation.rejectSlot);
  const requestPostponement = useMutation(api.negotiation.requestPostponement);
  const respondToPostponement = useMutation(api.negotiation.respondToPostponement);
  const imposePostponement = useMutation(api.negotiation.imposePostponement);
  const submitSheet = useMutation(api.sheets.submit);
  const validateSheet = useMutation(api.sheets.validate);
  const disputeSheet = useMutation(api.sheets.dispute);
  const settleDispute = useMutation(api.sheets.settleDispute);
  const forfeit = useMutation(api.sheets.forfeit);
  const cancelForfeit = useMutation(api.sheets.cancelForfeit);
  const recordResult = useMutation(api.sheets.record);
  const fixSlot = useMutation(api.negotiation.fixSlot);
  const updateMatch = useMutation(api.matches.update);
  const removeMatch = useMutation(api.matches.remove);
  const router = useRouter();

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Deux grilles distinctes : celle du receveur part vide, celle de l'arbitrage part de la
  // feuille contestée. Les mêlerait-on qu'un préremplissage écraserait une saisie en cours.
  const [sheetSets, setSheetSets] = useState(emptySetInputs);
  const [arbitrationSets, setArbitrationSets] = useState(emptySetInputs);
  const [arbitrationSeed, setArbitrationSeed] = useState<string | null>(null);
  const [gridFormat, setGridFormat] = useState<MatchFormat | null>(null);
  const [homeLineup, setHomeLineup] = useState<string[]>([]);
  const [awayLineup, setAwayLineup] = useState<string[]>([]);
  // Plateau : la composition d'une équipe est reprise de son match précédent de la journée.
  const [lineupSeed, setLineupSeed] = useState<string | null>(null);
  // Annonce, au fil de la saisie, qu'une date sort de la fenêtre (ADR-0006).
  const [proposalOutside, setProposalOutside] = useState(false);
  // Correction d'une feuille par l'administrateur : la grille part de la feuille existante.
  const [correctionSeed, setCorrectionSeed] = useState<string | null>(null);
  const [confirmingRemoval, setConfirmingRemoval] = useState(false);

  async function guard(action: () => Promise<unknown>, success?: string) {
    setError(null);
    setNotice(null);
    try {
      await action();
      if (success !== undefined) {
        setNotice(success);
      }
    } catch (caught) {
      setError(errorMessage(caught, "Action impossible."));
    }
  }

  if (match === undefined) {
    return <main className="mx-auto max-w-3xl px-6 py-10 text-sm">Chargement…</main>;
  }
  if (match === null) {
    return <main className="mx-auto max-w-3xl px-6 py-10 text-sm">Match inconnu.</main>;
  }

  const now = Date.now();
  const pendingProposal = history?.proposals.find((proposal) => proposal.status === "pending");
  const pendingPostponement = history?.postponements.find(
    (request) => request.status === "pending",
  );
  const playable = match.slot !== undefined && now >= match.slot.at;

  const homeColumn: ScoreColumnTeam = {
    teamId: match.homeTeamId,
    teamName: match.homeTeamName,
    clubName: match.homeClubName,
    clubLogoUrl: match.homeClubLogoUrl,
  };
  const awayColumn: ScoreColumnTeam = {
    teamId: match.awayTeamId,
    teamName: match.awayTeamName,
    clubName: match.awayClubName,
    clubLogoUrl: match.awayClubLogoUrl,
  };

  // La grille de saisie suit le format du championnat, connu une fois la query revenue :
  // cinq lignes au format standard, deux en plateau. Même motif d'ajustement pendant le rendu.
  if (championship !== undefined && gridFormat !== format) {
    setGridFormat(format);
    setSheetSets(emptySetInputs(format));
  }

  // Reprise de la composition du plateau, une seule fois par match : le repère évite
  // d'écraser une composition ajustée à la main.
  if (
    isPlateau &&
    match.state === "confirmed" &&
    homeCandidates !== undefined &&
    awayCandidates !== undefined
  ) {
    const key = `${matchId}`;
    if (key !== lineupSeed) {
      setLineupSeed(key);
      setHomeLineup(homeCandidates.previousOnMatchday);
      setAwayLineup(awayCandidates.previousOnMatchday);
    }
  }

  // Arbitrage : l'administrateur corrige un score, il ne le ressaisit pas. On amorce donc
  // la grille avec la feuille contestée. Motif React d'ajustement d'état pendant le rendu :
  // le repère évite de réécraser les corrections à chaque re-rendu, et le statut le fait
  // repartir si la feuille retombe en litige plus tard.
  // Correction : même motif, la grille et les compositions partent de la feuille existante.
  const correctedSheet = correcting && sheet ? sheet : null;
  if (correctedSheet !== null) {
    const key = `${match.state}:${JSON.stringify(correctedSheet.sets)}:${correctedSheet.homeLineup
      .map((player) => player._id)
      .join()}:${correctedSheet.awayLineup.map((player) => player._id).join()}`;
    if (key !== correctionSeed) {
      setCorrectionSeed(key);
      setSheetSets(setInputsFrom(correctedSheet.sets, format));
      setHomeLineup(correctedSheet.homeLineup.map((player) => player._id));
      setAwayLineup(correctedSheet.awayLineup.map((player) => player._id));
    }
  }

  // Plus de feuille du tout : la grille repart vide. Annuler un forfait en supprime une,
  // et sans ça la saisie qui s'ouvre derrière resterait préremplie du score conventionnel
  // — 25-0, 25-0, 25-0 — qu'un enregistrement transformerait en résultat joué. Le repère
  // ne bouge plus ensuite, donc une saisie en cours n'est jamais écrasée. Les compositions
  // n'ont pas besoin du même soin : un forfait n'en aligne aucune.
  if (sheet === null) {
    const key = `${match.state}:sans-feuille`;
    if (key !== correctionSeed) {
      setCorrectionSeed(key);
      setSheetSets(emptySetInputs(format));
    }
  }

  const disputedSheet = match.state === "disputed" && sheet ? sheet : null;
  if (disputedSheet !== null) {
    // Le repère décrit la feuille elle-même : il ne bouge pas quand l'administrateur tape,
    // et repart si la feuille contestée change réellement.
    const key = `${disputedSheet.status}:${JSON.stringify(disputedSheet.sets)}`;
    if (key !== arbitrationSeed) {
      setArbitrationSeed(key);
      setArbitrationSets(setInputsFrom(disputedSheet.sets, format));
    }
  }

  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <p className="text-muted-foreground text-sm">
        {matchdayNoun(championship?.format)} {match.matchdayNumber}
        {isPlateau && match.slot !== undefined
          ? ` · ${formatPlateau(match.slot)}`
          : ` · ${formatWindow(match.windowStart, match.windowEnd)}`}
        {championship ? ` · ${championship.name}` : ""}
      </p>
      <h1 className="flex flex-wrap items-center gap-3 text-2xl font-semibold tracking-tight">
        <ClubLogo name={match.homeClubName} logoUrl={match.homeClubLogoUrl} size={36} />
        <Link href={`/equipes/${match.homeTeamId}`} className="hover:underline">
          {match.homeTeamName}
        </Link>
        <span className="text-muted-foreground">—</span>
        <ClubLogo name={match.awayClubName} logoUrl={match.awayClubLogoUrl} size={36} />
        <Link href={`/equipes/${match.awayTeamId}`} className="hover:underline">
          {match.awayTeamName}
        </Link>
      </h1>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Badge variant={matchStateVariant[match.state]}>
          {/* Un plateau n'a pas de créneau négocié : confirmé veut dire « à jouer ». */}
          {isPlateau && match.state === "confirmed" ? "À jouer" : matchStateLabel(match)}
        </Badge>
        {match.slot === undefined ? (
          match.postponement === undefined ? (
            <span className="text-muted-foreground text-sm">Créneau à fixer</span>
          ) : null
        ) : (
          <span className="text-sm">
            {formatDateTime(match.slot.at)} · {match.slot.venue}
          </span>
        )}
        {postponementNote(match) === null ? null : (
          <span className="text-muted-foreground text-sm">{postponementNote(match)}</span>
        )}
        {/* Signalement du déroulé administratif (ADR-0006) : pas pour le public. */}
        {history?.slotOutsideWindow ? (
          <Badge variant="secondary">{outsideWindowMessage(match.matchdayNumber)}</Badge>
        ) : null}
        {match.result === undefined ? null : (
          <span className="text-sm font-semibold">
            {formatSets(match.result.homeSets, match.result.awaySets)}
            {match.forfeitAgainst !== undefined
              ? " (forfait)"
              : match.result.winnerTeamId === undefined
                ? " (match nul)"
                : ""}
          </span>
        )}
      </div>

      {error === null ? null : <p className="mt-4 text-sm text-red-600">{error}</p>}
      {notice === null ? null : <p className="mt-4 text-sm text-green-700">{notice}</p>}

      {publicSheet === undefined || publicSheet === null ? null : (
        <Card className="mt-6">
          <CardHeader>
            <CardTitle className="text-base">Feuille de match</CardTitle>
            {publicSheet.isForfeit ? <CardDescription>Forfait</CardDescription> : null}
          </CardHeader>
          <CardContent className="flex flex-col gap-6">
            <SetsTable
              homeTeamName={match.homeTeamName}
              awayTeamName={match.awayTeamName}
              sets={publicSheet.sets}
              format={format}
            />
            {publicSheet.homeLineup.length === 0 && publicSheet.awayLineup.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                Aucune composition : le match ne s&apos;est pas joué.
              </p>
            ) : (
              <LineupSummary
                homeTeamName={match.homeTeamName}
                awayTeamName={match.awayTeamName}
                sheet={publicSheet}
              />
            )}
          </CardContent>
        </Card>
      )}

      {history === undefined ? null : (
        <>
          {pendingPostponement !== undefined && !pendingPostponement.requestedByMe ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Demande de report à trancher</CardTitle>
                <CardDescription>
                  {pendingPostponement.requestedByName} : « {pendingPostponement.reason} »
                </CardDescription>
              </CardHeader>
              <CardContent className="flex gap-3">
                <Button
                  onClick={() =>
                    guard(
                      () => respondToPostponement({ matchId, accept: true }),
                      "Report accepté : le match retourne en négociation.",
                    )
                  }
                >
                  Accepter le report
                </Button>
                <Button
                  variant="outline"
                  onClick={() =>
                    guard(
                      () => respondToPostponement({ matchId, accept: false }),
                      "Report refusé : le créneau tient.",
                    )
                  }
                >
                  Refuser
                </Button>
              </CardContent>
            </Card>
          ) : null}

          {match.state === "planned" && (history.iAmHome || history.iAmAdmin) ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Proposer un créneau</CardTitle>
                <CardDescription>
                  La date est attendue dans la fenêtre de la journée (
                  {formatWindow(match.windowStart, match.windowEnd)}). Le visiteur valide
                  ensuite, ou son silence vaut accord au bout de 7 jours. Un match avancé ou
                  retardé par arrangement peut se jouer hors fenêtre : il sera signalé, et le
                  visiteur devra valider explicitement.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  className="flex flex-wrap items-end gap-3"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    const form = new FormData(event.currentTarget);
                    const at = parisTimestampFromInput(String(form.get("at")));
                    if (at === null) {
                      setError("Date ou heure invalide.");
                      return;
                    }
                    await guard(async () => {
                      const { tacitDeadline, outsideWindow } = await proposeSlot({
                        matchId,
                        at,
                        venue: String(form.get("venue")),
                      });
                      setNotice(
                        outsideWindow
                          ? "Proposition envoyée, hors de la fenêtre de la journée : elle est signalée, et le visiteur doit la valider explicitement."
                          : tacitDeadline === null
                            ? "Proposition envoyée. Le créneau est trop proche pour un accord tacite : le visiteur doit valider explicitement."
                            : `Proposition envoyée. Sans réponse, elle sera acceptée ${formatCountdown(tacitDeadline)}.`,
                      );
                    });
                  }}
                >
                  <div>
                    <Label htmlFor="at">Date et heure</Label>
                    <Input
                      id="at"
                      name="at"
                      type="datetime-local"
                      className="mt-2"
                      required
                      min={inputValueFromTimestamp(now)}
                      onChange={(event) => {
                        const at = parisTimestampFromInput(event.target.value);
                        setProposalOutside(at !== null && isOutsideWindow(at, match));
                      }}
                      defaultValue={inputValueFromTimestamp(
                        Math.max(match.windowStart, now + 7 * 86_400_000),
                      )}
                    />
                  </div>
                  <div className="min-w-56 flex-1">
                    <Label htmlFor="venue">Lieu</Label>
                    <Input
                      id="venue"
                      name="venue"
                      className="mt-2"
                      required
                      defaultValue={history.defaultVenue}
                    />
                  </div>
                  <Button type="submit">Proposer</Button>
                  {proposalOutside ? (
                    <p className="w-full text-sm">
                      <Badge variant="secondary">Hors fenêtre</Badge> Cette date sort de la
                      fenêtre de la journée : pas de validation tacite, le visiteur devra
                      répondre.
                    </p>
                  ) : null}
                </form>
              </CardContent>
            </Card>
          ) : null}

          {match.state === "awaitingSlot" &&
          pendingProposal !== undefined &&
          (history.iAmAway || history.iAmAdmin) ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Créneau proposé</CardTitle>
                <CardDescription>
                  {formatDateTime(pendingProposal.at)} · {pendingProposal.venue} — proposé par{" "}
                  {pendingProposal.proposedByName}.
                  {pendingProposal.outsideWindow
                    ? ` ${outsideWindowMessage(match.matchdayNumber)} Votre validation explicite est requise.`
                    : pendingProposal.deadline === null
                      ? " Le créneau est proche : votre validation explicite est requise."
                      : ` Sans réponse, il sera accepté ${formatCountdown(pendingProposal.deadline)}.`}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex gap-3">
                <Button
                  onClick={() => guard(() => acceptSlot({ matchId }), "Créneau confirmé.")}
                >
                  Valider ce créneau
                </Button>
                <Button
                  variant="outline"
                  onClick={() =>
                    guard(
                      () => rejectSlot({ matchId }),
                      "Créneau refusé : le receveur en proposera un autre.",
                    )
                  }
                >
                  Refuser
                </Button>
              </CardContent>
            </Card>
          ) : null}

          {match.state === "confirmed" && !isPlateau && pendingPostponement?.requestedByMe ? (
            <p className="text-muted-foreground mt-6 text-sm">
              Report demandé : « {pendingPostponement.reason} ». En attente de la réponse de
              l&apos;adversaire.
            </p>
          ) : null}

          {/*
           * Aussi après l'heure du match, tant qu'aucune feuille n'est saisie : un match
           * annulé le jour même se signale reporté, au lieu de rester « confirmé » à une date
           * passée sans qu'on sache s'il a été joué.
           */}
          {match.state === "confirmed" && !isPlateau && pendingPostponement === undefined ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">
                  {playable ? "Le match n'a pas eu lieu ? Signaler un report" : "Demander un report"}
                </CardTitle>
                <CardDescription>
                  {playable
                    ? "S'il n'a pas été joué à la date prévue, indiquez pourquoi. L'adversaire devra confirmer, puis le receveur proposera un nouveau créneau."
                    : "L'adversaire devra l'accepter."}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  className="flex flex-col gap-3"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    const form = new FormData(event.currentTarget);
                    const element = event.currentTarget;
                    await guard(async () => {
                      await requestPostponement({
                        matchId,
                        reason: String(form.get("reason")),
                      });
                      element.reset();
                    }, "Demande de report envoyée.");
                  }}
                >
                  <div>
                    <Label htmlFor="reason">Motif</Label>
                    <Textarea
                      id="reason"
                      name="reason"
                      className="mt-2"
                      required
                      placeholder="Gymnase indisponible, effectif décimé…"
                    />
                  </div>
                  <div className="flex gap-3">
                    <Button type="submit" variant="outline">
                      Demander le report
                    </Button>
                    {history.iAmAdmin ? (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() =>
                          guard(
                            () =>
                              imposePostponement({
                                matchId,
                                reason: "Report imposé par le comité.",
                              }),
                            "Report imposé.",
                          )
                        }
                      >
                        Imposer le report (comité)
                      </Button>
                    ) : null}
                  </div>
                </form>
              </CardContent>
            </Card>
          ) : null}

          {unscheduled && !playedEarly ? (
            <div className="mt-3">
              <Button variant="outline" onClick={() => setPlayedEarly(true)}>
                Le match a déjà été joué ? Saisir le résultat
              </Button>
            </div>
          ) : null}

          {(playable && entering && (match.state === "confirmed" || correcting)) ||
          (unscheduled && playedEarly) ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">
                  {unscheduled
                    ? "Résultat d'un match joué sans créneau fixé"
                    : correcting
                    ? "Corriger la feuille (administrateur)"
                    : isPlateau
                      ? "Résultat du plateau"
                      : "Feuille de match"}
                </CardTitle>
                <CardDescription>
                  {unscheduled
                    ? isAdmin
                      ? "Indiquez quand et où le match s'est joué, puis le score et les compositions. En administrateur, le match est terminé dès l'enregistrement."
                      : "Indiquez quand et où le match s'est joué, puis le score et les compositions. Le visiteur validera l'ensemble, date comprise ; la négociation en cours est annulée."
                    : correcting
                    ? "Score et compositions partent de la feuille actuelle. L'enregistrement termine le match, sans validation du visiteur."
                    : isAdmin && !isPlateau
                      ? "En administrateur, la feuille est enregistrée directement : le match est terminé sans validation du visiteur."
                      : isPlateau
                    ? "Saisissez le score des 2 sets et les compositions. Le match est terminé dès l'enregistrement : pas de validation du visiteur. La composition de chaque équipe est reprise de son match précédent du plateau."
                    : "Transcrivez la feuille unique : le score par set et les compositions des deux équipes. Le visiteur validera l'ensemble."}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-6">
                {unscheduled ? (
                  <div className="flex flex-wrap items-end gap-3">
                    <div>
                      <Label htmlFor="played-at">Joué le</Label>
                      <Input
                        id="played-at"
                        type="datetime-local"
                        className="mt-2"
                        required
                        max={inputValueFromTimestamp(now)}
                        value={playedAtInput}
                        onChange={(event) => setPlayedAtInput(event.target.value)}
                      />
                    </div>
                    <div className="min-w-56 flex-1">
                      <Label htmlFor="played-venue">Lieu</Label>
                      <Input
                        id="played-venue"
                        className="mt-2"
                        required
                        value={playedVenue ?? history.defaultVenue}
                        onChange={(event) => setPlayedVenue(event.target.value)}
                      />
                    </div>
                    <Button variant="ghost" onClick={() => setPlayedEarly(false)}>
                      Annuler
                    </Button>
                  </div>
                ) : null}
                <div>
                  <p className="text-sm font-medium">Score par set</p>
                  <div className="mt-2">
                    <SetScoresInput
                      home={homeColumn}
                      away={awayColumn}
                      sets={sheetSets}
                      onChange={setSheetSets}
                      format={format}
                    />
                  </div>
                </div>

                <LineupPicker
                  title={`Composition ${match.homeTeamName}`}
                  players={homeCandidates?.players ?? []}
                  context={homeCandidates?.context ?? null}
                  selected={homeLineup}
                  onToggle={setHomeLineup}
                />
                <LineupPicker
                  title={`Composition ${match.awayTeamName}`}
                  players={awayCandidates?.players ?? []}
                  context={awayCandidates?.context ?? null}
                  selected={awayLineup}
                  onToggle={setAwayLineup}
                />

                <Button
                  className="self-start"
                  onClick={() =>
                    guard(async () => {
                      if (unscheduled && playedAt === null) {
                        throw new Error("Indiquez la date et l'heure où le match s'est joué.");
                      }
                      const payload = {
                        matchId,
                        sets: collectSets(sheetSets),
                        homeLineup: homeLineup as Id<"players">[],
                        awayLineup: awayLineup as Id<"players">[],
                        ...(unscheduled && playedAt !== null
                          ? { slot: { at: playedAt, venue: playedVenue ?? history.defaultVenue } }
                          : {}),
                      };
                      if (isAdmin) {
                        await recordResult(payload);
                        setNotice(
                          correcting
                            ? "Feuille corrigée."
                            : "Résultat enregistré : le match entre au classement.",
                        );
                        if (correcting) {
                          return;
                        }
                      } else {
                        const { tacitDeadline } = await submitSheet(payload);
                        setNotice(
                          `Feuille envoyée. Sans réponse du visiteur, elle sera validée ${formatCountdown(tacitDeadline)}.`,
                        );
                      }
                      setSheetSets(emptySetInputs(format));
                      setHomeLineup([]);
                      setAwayLineup([]);
                    })
                  }
                >
                  {correcting
                    ? "Enregistrer la correction"
                    : isAdmin
                      ? "Enregistrer le résultat"
                      : "Envoyer la feuille"}
                </Button>
              </CardContent>
            </Card>
          ) : null}

          {match.state === "awaitingSheet" && sheet !== undefined && sheet !== null ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Feuille à valider</CardTitle>
                <CardDescription>
                  {sheet.deadline === null
                    ? "Votre validation est requise."
                    : `Validation tacite ${formatCountdown(sheet.deadline)}.`}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <SetsTable
                  homeTeamName={match.homeTeamName}
                  awayTeamName={match.awayTeamName}
                  sets={sheet.sets}
                  format={format}
                />
                <FlaggedLineups
                  homeTeamName={match.homeTeamName}
                  awayTeamName={match.awayTeamName}
                  sheet={sheet}
                />
                {sheet.submittedByMe && !history.iAmAdmin ? (
                  <p className="text-muted-foreground text-sm">
                    Vous avez saisi cette feuille : sa validation revient à l&apos;équipe adverse.
                  </p>
                ) : (
                  <form
                    className="flex flex-col gap-3"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      await guard(
                        () =>
                          disputeSheet({ matchId, reason: String(form.get("reason")) }),
                        "Feuille contestée : le comité tranchera.",
                      );
                    }}
                  >
                    <Button
                      type="button"
                      onClick={() =>
                        guard(
                          () => validateSheet({ matchId }),
                          "Feuille validée : le match entre au classement.",
                        )
                      }
                    >
                      Valider la feuille
                    </Button>
                    <div>
                      <Label htmlFor="dispute">Ou contester, avec un motif</Label>
                      <Textarea id="dispute" name="reason" className="mt-2" required />
                    </div>
                    <Button type="submit" variant="outline">
                      Contester
                    </Button>
                  </form>
                )}
              </CardContent>
            </Card>
          ) : null}

          {match.state === "completed" && sheet !== undefined && sheet !== null ? (
            <FlaggedSummary sheet={sheet} />
          ) : null}

          {match.state === "disputed" && history.iAmAdmin && sheet ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Arbitrer le litige</CardTitle>
                <CardDescription>
                  Motif de la contestation : « {sheet.disputeReason ?? "non précisé"} ».
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <div>
                  <p className="text-sm font-medium">Feuille contestée</p>
                  <div className="mt-2">
                    <SetsTable
                      homeTeamName={match.homeTeamName}
                      awayTeamName={match.awayTeamName}
                      sets={sheet.sets}
                      format={format}
                    />
                  </div>
                </div>
                <FlaggedLineups
                  homeTeamName={match.homeTeamName}
                  awayTeamName={match.awayTeamName}
                  sheet={sheet}
                />
                <div>
                  <p className="text-sm font-medium">
                    Score à arrêter{" "}
                    <span className="text-muted-foreground font-normal">
                      (prérempli avec la feuille contestée : corrigez ce qui doit l&apos;être)
                    </span>
                  </p>
                  <div className="mt-2">
                    <SetScoresInput
                      home={homeColumn}
                      away={awayColumn}
                      sets={arbitrationSets}
                      onChange={setArbitrationSets}
                      idPrefix="Arbitrage — "
                      format={format}
                    />
                  </div>
                </div>
                <Button
                  className="self-start"
                  onClick={() =>
                    guard(
                      () => settleDispute({ matchId, sets: collectSets(arbitrationSets) }),
                      "Litige tranché : le score est arrêté.",
                    )
                  }
                >
                  Arrêter ce score
                </Button>
              </CardContent>
            </Card>
          ) : null}

          {history.iAmAdmin && match.forfeitAgainst !== undefined ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Annuler le forfait</CardTitle>
                <CardDescription>
                  Le match retrouve l&apos;état qui était le sien avant le forfait : score
                  conventionnel effacé, sortie du classement. À utiliser quand le forfait a
                  été prononcé par erreur — sur la mauvaise équipe ou le mauvais match. Pour
                  le remplacer par un résultat joué, c&apos;est la saisie administrateur
                  qu&apos;il faut, pas l&apos;annulation.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Button
                  variant="outline"
                  onClick={() =>
                    guard(
                      () => cancelForfeit({ matchId }),
                      "Forfait annulé : le match est revenu à son état d'avant.",
                    )
                  }
                >
                  Annuler le forfait
                </Button>
              </CardContent>
            </Card>
          ) : null}

          {history.iAmAdmin && match.state !== "completed" ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Prononcer un forfait</CardTitle>
                <CardDescription>
                  Le match est terminé sur un score conventionnel de{" "}
                  {forfeitScore(format).length}-0 (25-0 par set).
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-3">
                <Button
                  variant="outline"
                  onClick={() =>
                    guard(
                      () => forfeit({ matchId, forfeitingTeamId: match.homeTeamId }),
                      "Forfait enregistré.",
                    )
                  }
                >
                  Forfait de {match.homeTeamName}
                </Button>
                <Button
                  variant="outline"
                  onClick={() =>
                    guard(
                      () => forfeit({ matchId, forfeitingTeamId: match.awayTeamId }),
                      "Forfait enregistré.",
                    )
                  }
                >
                  Forfait de {match.awayTeamName}
                </Button>
              </CardContent>
            </Card>
          ) : null}

          {isAdmin ? (
            <Card className="mt-6">
              <CardHeader>
                <CardTitle className="text-base">Administration du match</CardTitle>
                <CardDescription>
                  Corrections réservées à l&apos;administrateur, à tout stade du match.
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-6">
                {/*
                 * Rendu une fois les listes chargées : un <select> pose sa valeur par défaut à
                 * son premier rendu, et sans ses options il retomberait sur la première.
                 */}
                {championshipDays === undefined || championshipTeams === undefined ? (
                  <p className="text-muted-foreground text-sm">Chargement…</p>
                ) : (
                <form
                  className="flex flex-wrap items-end gap-3"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    const form = new FormData(event.currentTarget);
                    await guard(
                      () =>
                        updateMatch({
                          matchId,
                          matchdayId: String(form.get("matchdayId")) as Id<"matchdays">,
                          // Un champ désactivé n'est pas envoyé : les équipes restent alors.
                          homeTeamId: (form.get("homeTeamId") ?? match.homeTeamId) as Id<"teams">,
                          awayTeamId: (form.get("awayTeamId") ?? match.awayTeamId) as Id<"teams">,
                        }),
                      "Match modifié.",
                    );
                  }}
                >
                  <div>
                    <Label htmlFor="edit-matchday">{matchdayNoun(championship?.format)}</Label>
                    <Select
                      id="edit-matchday"
                      name="matchdayId"
                      className="mt-2"
                      key={match.matchdayId}
                      defaultValue={match.matchdayId}
                    >
                      {championshipDays.map((day) => (
                        <option key={day._id} value={day._id}>
                          {matchdayNoun(championship?.format)} {day.number}
                        </option>
                      ))}
                    </Select>
                  </div>
                  {(["homeTeamId", "awayTeamId"] as const).map((field) => (
                    <div key={field} className="min-w-40 flex-1">
                      <Label htmlFor={`edit-${field}`}>
                        {field === "homeTeamId" ? "Reçoit" : "Se déplace"}
                      </Label>
                      <Select
                        id={`edit-${field}`}
                        name={field}
                        className="mt-2"
                        key={match[field]}
                        defaultValue={match[field]}
                        disabled={
                          match.state === "awaitingSheet" ||
                          match.state === "disputed" ||
                          match.state === "completed"
                        }
                      >
                        {championshipTeams.map((team) => (
                          <option key={team._id} value={team._id}>
                            {team.name}
                          </option>
                        ))}
                      </Select>
                    </div>
                  ))}
                  <Button type="submit" variant="outline">
                    Enregistrer
                  </Button>
                  {/* Inverse d'un geste une affiche saisie à l'envers. */}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={
                      match.state === "awaitingSheet" ||
                      match.state === "disputed" ||
                      match.state === "completed"
                    }
                    onClick={() =>
                      guard(
                        () =>
                          updateMatch({
                            matchId,
                            homeTeamId: match.awayTeamId,
                            awayTeamId: match.homeTeamId,
                          }),
                        `${match.awayTeamName} reçoit désormais ${match.homeTeamName}.`,
                      )
                    }
                  >
                    <ArrowLeftRight className="size-4" />
                    Inverser
                  </Button>
                  {match.state === "awaitingSheet" ||
                  match.state === "disputed" ||
                  match.state === "completed" ? (
                    <p className="text-muted-foreground w-full text-xs">
                      Ce match a une feuille : ses équipes ne changent plus. Pour une autre
                      affiche, supprimez-le et recréez-le.
                    </p>
                  ) : null}
                </form>
                )}

                {isPlateau ? (
                  <p className="text-muted-foreground border-t pt-4 text-sm">
                    Le créneau d&apos;un match de plateau est celui du plateau : déplacez le
                    plateau depuis l&apos;écran du championnat.
                  </p>
                ) : (
                  <form
                    className="flex flex-wrap items-end gap-3 border-t pt-4"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      const at = parisTimestampFromInput(String(form.get("at")));
                      if (at === null) {
                        setError("Date ou heure invalide.");
                        return;
                      }
                      await guard(
                        () => fixSlot({ matchId, at, venue: String(form.get("venue")) }),
                        match.state === "awaitingSheet" ||
                          match.state === "disputed" ||
                          match.state === "completed"
                          ? "Créneau corrigé."
                          : "Créneau fixé : le match est confirmé.",
                      );
                    }}
                  >
                    <div>
                      <Label htmlFor="fix-at">Date et heure</Label>
                      <Input
                        id="fix-at"
                        name="at"
                        type="datetime-local"
                        className="mt-2"
                        required
                        key={match.slot?.at ?? "none"}
                        defaultValue={
                          match.slot === undefined
                            ? undefined
                            : inputValueFromTimestamp(match.slot.at)
                        }
                      />
                    </div>
                    <div className="min-w-56 flex-1">
                      <Label htmlFor="fix-venue">Lieu</Label>
                      <Input
                        id="fix-venue"
                        name="venue"
                        className="mt-2"
                        required
                        key={match.slot?.venue ?? history.defaultVenue}
                        defaultValue={match.slot?.venue ?? history.defaultVenue}
                      />
                    </div>
                    <Button type="submit" variant="outline">
                      Fixer le créneau
                    </Button>
                    <p className="text-muted-foreground w-full text-xs">
                      Sans proposition ni validation : la négociation en cours est annulée et le
                      match confirmé. Après la feuille, seul le créneau est corrigé.
                    </p>
                  </form>
                )}

                <div className="flex flex-wrap items-center gap-3 border-t pt-4">
                  {confirmingRemoval ? (
                    <>
                      <p className="text-sm">
                        Supprimer ce match avec sa feuille, ses compositions et son historique ?
                        {match.state === "completed" ? " Il sortira du classement." : ""}
                      </p>
                      <Button
                        variant="destructive"
                        onClick={() =>
                          guard(async () => {
                            await removeMatch({ matchId });
                            router.push(`/administration/championnats/${match.championshipId}`);
                          })
                        }
                      >
                        Supprimer définitivement
                      </Button>
                      <Button variant="ghost" onClick={() => setConfirmingRemoval(false)}>
                        Annuler
                      </Button>
                    </>
                  ) : (
                    <Button variant="ghost" onClick={() => setConfirmingRemoval(true)}>
                      Supprimer le match…
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          ) : null}

          {isPlateau ? null : (
          <Card className="mt-6">
            <CardHeader>
              <CardTitle className="text-base">Historique</CardTitle>
              <CardDescription>
                Rien n&apos;est effacé : les propositions refusées et les demandes de report
                restent lisibles.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-sm">
              {history.proposals.length === 0 && history.postponements.length === 0 ? (
                <p className="text-muted-foreground">Aucune négociation engagée.</p>
              ) : null}
              {history.proposals.map((proposal) => (
                <p key={proposal._id}>
                  <span className="text-muted-foreground">Créneau</span>{" "}
                  {formatDateTime(proposal.at)} · {proposal.venue} —{" "}
                  {proposalStatusLabels[proposal.status]} (proposé par {proposal.proposedByName})
                  {proposal.outsideWindow ? (
                    <Badge variant="secondary" className="ml-2">
                      Hors fenêtre
                    </Badge>
                  ) : null}
                </p>
              ))}
              {history.postponements.map((request) => (
                <p key={request._id}>
                  <span className="text-muted-foreground">Report</span> « {request.reason} » —{" "}
                  {postponementStatusLabels[request.status]} (demandé par{" "}
                  {request.requestedByName})
                </p>
              ))}
            </CardContent>
          </Card>
          )}
        </>
      )}
    </main>
  );
}

type PrivateSheet = NonNullable<FunctionReturnType<typeof api.sheets.get>>;
type PrivateLineupPlayer = PrivateSheet["homeLineup"][number];

/** La situation d'un joueur aligné, et ses signalements, à côté de son nom. */
function ReinforcementBadges({
  player,
  quota,
}: {
  player: PrivateLineupPlayer;
  quota: PrivateSheet["quota"];
}) {
  const { reinforcement } = player;
  const label = kindLabel(reinforcement.kind);
  return (
    <>
      {label === null ? null : (
        <Badge variant="muted">
          {label}
          {reinforcement.originTeamName === null ? "" : ` · ${reinforcement.originTeamName}`}
          {reinforcement.kind === "upward"
            ? ` · ${reinforcement.upperMatchNumber}/${UPPER_LEVEL_MATCH_LIMIT}`
            : ""}
        </Badge>
      )}
      {reinforcement.flags.map((flag) => (
        <Badge key={flag} variant="secondary">
          {flagMessage(flag, { playerId: player._id, ...reinforcement }, quota)}
        </Badge>
      ))}
    </>
  );
}

/**
 * Compositions d'une feuille, avec renforts et signalements : ce que le visiteur doit voir
 * avant de valider, et l'administrateur avant de trancher. Jamais sur la feuille publique.
 */
function FlaggedLineups({
  homeTeamName,
  awayTeamName,
  sheet,
}: {
  homeTeamName: string;
  awayTeamName: string;
  sheet: PrivateSheet;
}) {
  const column = (teamName: string, lineup: PrivateLineupPlayer[]) => (
    <div>
      <p className="font-medium">{teamName}</p>
      <ul className="mt-1 flex flex-col gap-1">
        {lineup.map((player) => (
          <li key={player._id} className="flex flex-wrap items-center gap-2">
            <Link href={`/joueurs/${player._id}`} className="text-muted-foreground hover:underline">
              {player.name}
            </Link>
            <ReinforcementBadges player={player} quota={sheet.quota} />
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <div className="grid gap-4 text-sm sm:grid-cols-2">
      {column(homeTeamName, sheet.homeLineup)}
      {column(awayTeamName, sheet.awayLineup)}
    </div>
  );
}

/** Pour un match terminé : les renforts signalés, rappelés aux comptes concernés. */
function FlaggedSummary({ sheet }: { sheet: PrivateSheet }) {
  const flagged = [...sheet.homeLineup, ...sheet.awayLineup].filter(
    (player) => player.reinforcement.flags.length > 0,
  );
  if (flagged.length === 0) {
    return null;
  }
  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="text-base">Renforts signalés</CardTitle>
        <CardDescription>
          La feuille a été acceptée : ces signalements restent visibles du comité.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-1 text-sm">
        {flagged.map((player) => (
          <p key={player._id} className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{player.name}</span>
            <ReinforcementBadges player={player} quota={sheet.quota} />
          </p>
        ))}
      </CardContent>
    </Card>
  );
}

function LineupSummary({
  homeTeamName,
  awayTeamName,
  sheet,
}: {
  homeTeamName: string;
  awayTeamName: string;
  sheet: { homeLineup: { _id: string; name: string }[]; awayLineup: { _id: string; name: string }[] };
}) {
  return (
    <div className="grid gap-4 text-sm sm:grid-cols-2">
      <div>
        <p className="font-medium">{homeTeamName}</p>
        <ul className="text-muted-foreground mt-1">
          {sheet.homeLineup.map((player) => (
            <li key={player._id}>
              <Link href={`/joueurs/${player._id}`} className="hover:underline">
                {player.name}
              </Link>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="font-medium">{awayTeamName}</p>
        <ul className="text-muted-foreground mt-1">
          {sheet.awayLineup.map((player) => (
            <li key={player._id}>
              <Link href={`/joueurs/${player._id}`} className="hover:underline">
                {player.name}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
