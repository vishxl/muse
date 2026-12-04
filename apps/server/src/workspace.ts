import { randomUUID } from "node:crypto";
import { localDateTime } from "../../../packages/domain/src/date-time.ts";
import type {
  ActionProposal,
  ActivityEntry,
  Artifact,
  BrowserSession,
  CalendarEvent,
  Mail,
  ProposalInput,
  Workspace,
} from "../../../packages/domain/src/index.ts";
import { GoogleClient } from "../../../packages/integrations/src/google.ts";
import { createSamplePdf } from "../../../packages/integrations/src/pdf.ts";
import type { ActionService } from "./actions.ts";
import { agentConfigured, type Config } from "./config.ts";
import type { Connectors } from "./connectors.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Files } from "./files.ts";
import type { GoogleAuth } from "./google-auth.ts";

export class WorkspaceService {
  private seeding = new Map<string, Promise<void>>();
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly files: Files,
    private readonly googleAuth: GoogleAuth,
    private readonly connectors?: Connectors,
  ) {}
  google(owner: string, connectionId?: string) {
    return new GoogleClient({
      getAccessToken: () => this.googleAuth.accessToken(owner, connectionId),
    });
  }
  async connection(owner: string) {
    if (this.config.mode === "sample") {
      const value = await this.db.get<{ enabled: boolean; connectionId?: string }>(
        owner,
        "settings",
        "google",
      );
      return value?.enabled === false
        ? null
        : { id: value?.connectionId ?? "sample-google", account: "alex@example.com" };
    }
    const tokens = await this.googleAuth.tokens(owner);
    return tokens ? { id: tokens.connectionId, account: tokens.account } : null;
  }
  async connected(owner: string) {
    if (this.config.mode === "sample")
      return (
        (await this.db.get<{ enabled: boolean }>(owner, "settings", "google"))?.enabled !== false
      );
    // Native Google or a managed connector both count as connected.
    return Boolean(await this.googleAuth.tokens(owner)) || (await this.composioActive(owner));
  }
  async calendars(owner: string) {
    const connection = await this.connection(owner);
    if (!connection) return [];
    if (this.config.mode === "sample")
      return [
        {
          id: "primary",
          name: "Personal",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          accessRole: "owner",
        },
      ];
    return this.google(owner, connection.id).listCalendars();
  }
  async events(
    owner: string,
    options: { calendarId?: string; timeMin?: string; timeMax?: string } = {},
  ) {
    return (await this.eventsPage(owner, options))?.events ?? [];
  }
  /** A missing connection is distinct from a connected calendar with no events. */
  async eventsPage(
    owner: string,
    options: { calendarId?: string; timeMin?: string; timeMax?: string } = {},
  ) {
    if (this.config.mode === "live" && !(await this.googleAuth.tokens(owner))) {
      if (await this.composioActive(owner))
        return { events: await this.composioEvents(owner, options), truncated: false };
      return null;
    }
    const connection = await this.connection(owner);
    if (!connection) return null;
    if (this.config.mode === "live")
      return this.google(owner, connection.id).listEventsPage(options);
    const lastIncluded = options.timeMax
      ? new Date(Date.parse(options.timeMax) - 1).toISOString()
      : undefined;
    const events = (await this.db.list<CalendarEvent>(owner, "events"))
      .filter((event) => event.calendarId === (options.calendarId ?? "primary"))
      .filter((event) => {
        // All-day events cover local dates, including days whose midnight is skipped.
        // Inspect the last included instant for the exclusive upper boundary.
        // Numeric civil-date keys also preserve ordering across expanded ISO years.
        if (event.allDay)
          return (
            (!lastIncluded ||
              Date.parse(event.start) <=
                Date.parse(localDateTime(lastIncluded, event.timeZone).date)) &&
            (!options.timeMin ||
              Date.parse(event.end) >
                Date.parse(localDateTime(options.timeMin, event.timeZone).date))
          );
        return (
          (!options.timeMax || Date.parse(event.start) < Date.parse(options.timeMax)) &&
          (!options.timeMin || Date.parse(event.end) > Date.parse(options.timeMin))
        );
      })
      .sort((a, b) => a.start.localeCompare(b.start));
    return { events, truncated: false };
  }
  private async cacheMail(owner: string, mail: Mail[], connectionId: string) {
    const imports = await this.db.list<{ id: string; artifactId: string; connectionId?: string }>(
      owner,
      "imports",
    );
    const result = mail.map((message) => ({
      ...message,
      attachments: message.attachments.map(
        (ref) =>
          imports.find((i) => i.id === ref && i.connectionId === connectionId)?.artifactId ?? ref,
      ),
    }));
    for (const message of result) await this.db.put(owner, "mail", { ...message, connectionId });
    return result;
  }
  async thread(owner: string, id: string) {
    if (this.config.mode === "live" && !(await this.googleAuth.tokens(owner))) {
      if (await this.composioActive(owner)) {
        const mail = await this.composioThread(owner, id);
        if (!mail.length) throw new AppError("Mail thread not found", 404);
        return this.cacheMail(owner, mail, "composio");
      }
      throw new AppError("Google is disconnected", 409);
    }
    const connection = await this.connection(owner);
    if (!connection) throw new AppError("Google is disconnected", 409);
    const mail =
      this.config.mode === "sample"
        ? (await this.db.list<Mail>(owner, "mail")).filter((m) => m.threadId === id)
        : await this.cacheMail(
            owner,
            await this.google(owner, connection.id).getThread(id),
            connection.id,
          );
    if (!mail.length) throw new AppError("Mail thread not found", 404);
    return mail.sort((a, b) => a.date.localeCompare(b.date));
  }
  async searchMail(owner: string, query: string) {
    if (this.config.mode === "live" && !(await this.googleAuth.tokens(owner))) {
      if (await this.composioActive(owner)) {
        const mail = await this.composioMail(owner, query || undefined);
        return this.cacheMail(owner, mail, "composio");
      }
      throw new AppError("Google is disconnected", 409);
    }
    const connection = await this.connection(owner);
    if (!connection) throw new AppError("Google is disconnected", 409);
    if (this.config.mode === "live")
      return this.cacheMail(
        owner,
        await this.google(owner, connection.id).listMail(query || "in:inbox"),
        connection.id,
      );
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return (await this.db.list<Mail>(owner, "mail"))
      .filter(
        (message) =>
          !/^Sent\b/i.test(message.label) &&
          words.every((word) =>
            `${message.sender} ${message.from} ${message.subject} ${message.body}`
              .toLowerCase()
              .includes(word),
          ),
      )
      .sort((a, b) => b.date.localeCompare(a.date));
  }
  async ensureSample(owner: string, actions: ActionService) {
    if (this.config.mode !== "sample") return;
    const active = this.seeding.get(owner);
    if (active) return active;
    const task = this.seed(owner, actions).finally(() => this.seeding.delete(owner));
    this.seeding.set(owner, task);
    await task;
  }
  private async seed(owner: string, actions: ActionService) {
    if (await this.db.get(owner, "settings", "seeded")) return;
    const file = await this.files.import(
      owner,
      "Field trip permission slip.pdf",
      await createSamplePdf(),
      "Gmail · Lincoln Middle School",
    );
    const now = new Date();
    const at = (h: number, m = 0) => {
      const d = new Date(now);
      d.setHours(h, m, 0, 0);
      return d.toISOString();
    };
    const mails: Mail[] = [
      {
        id: "mail-fieldtrip",
        threadId: "trip-thread",
        sender: "Lincoln Middle School",
        from: "office@lincoln.example",
        to: ["alex@example.com"],
        subject: "A little reminder: permission slips are due Friday",
        body: "Hi Alex,\n\nOur class is heading to the aquarium this Friday. Please complete the attached permission slip and send it back when you have a moment.\n\nWe’ll leave school at 8:15 AM and return by 4:30 PM. Please pack lunch and a water bottle.\n\nThank you!\nMs. Rivera\n\nThis message is included with your local workspace.",
        date: at(8, 42),
        unread: true,
        label: "School",
        attachments: [file.id],
      },
      {
        id: "mail-design",
        threadId: "design-thread",
        sender: "Jamie Chen",
        from: "jamie@example.com",
        to: ["alex@example.com"],
        subject: "Coffee and a catch-up?",
        body: "Hey Alex,\n\nWould love to catch up this week. I’m free Thursday afternoon. How does 3 PM at Bluebird Coffee sound?\n\nJamie\n\nThis invitation is part of your local workspace.",
        date: at(8, 15),
        unread: true,
        label: "Personal",
        attachments: [],
      },
      {
        id: "mail-stay",
        threadId: "stay-thread",
        sender: "The Seabird",
        from: "stay@seabird.example",
        to: ["alex@example.com"],
        subject: "Your weekend, all sorted",
        body: "Your reservation is confirmed.\n\nCheck-in: Friday, 3 PM\nCheck-out: Sunday, 11 AM\n\nThis fictional reservation demonstrates how OpenMuse can organize travel details.",
        date: at(7, 30),
        unread: false,
        label: "Travel",
        attachments: [],
      },
      {
        id: "mail-studio",
        threadId: "studio-thread",
        sender: "Studio North",
        from: "hello@studionorth.example",
        to: ["alex@example.com"],
        subject: "Notes from our last conversation",
        body: "Thanks for a thoughtful conversation yesterday. Let’s use our next session to review the prototype and pick the three flows for testing.\n\nThis project is part of your local workspace.",
        date: new Date(now.getTime() - 86400000).toISOString(),
        unread: false,
        label: "Work",
        attachments: [],
      },
    ];
    for (const mail of mails) await this.db.put(owner, "mail", mail);
    const base = {
      calendarId: "primary",
      allDay: false,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      description: "A little time to catch up",
      attendees: [],
    };
    for (const event of [
      {
        ...base,
        id: "event-standup",
        title: "A slow start · morning walk",
        start: at(9),
        end: at(9, 30),
        location: "Neighborhood",
      },
      {
        ...base,
        id: "event-review",
        title: "Design catch-up",
        start: at(11),
        end: at(11, 45),
        location: "Studio North",
      },
      {
        ...base,
        id: "event-lunch",
        title: "Lunch with Maya",
        start: at(13),
        end: at(14),
        location: "Little Saint",
      },
    ])
      await this.db.put(owner, "events", event);
    await actions.propose(owner, {
      kind: "calendar.create",
      data: {
        ...base,
        title: "Coffee with Jamie",
        start: at(15),
        end: at(16),
        location: "Bluebird Coffee",
        description: "Catch up over coffee",
        attendees: ["jamie@example.com"],
      },
    });
    await this.db.put(owner, "settings", { id: "google", enabled: true });
    await this.db.put(owner, "settings", { id: "seeded", value: true });
  }
  private async sourceSections(
    owner: string,
    wantMail: boolean,
    wantEvents: boolean,
    query?: string,
  ): Promise<{ mail: Mail[]; events: CalendarEvent[]; connected: boolean }> {
    let mail: Mail[] = [];
    let events: CalendarEvent[] = [];
    // Which source backs the reads: native Google or the managed connector.
    // "connected" alone cannot decide this — a managed connection also counts.
    const nativeConnected =
      this.config.mode === "live" && Boolean(await this.googleAuth.tokens(owner));
    const connected =
      this.config.mode === "sample"
        ? (await this.db.get<{ enabled: boolean }>(owner, "settings", "google"))?.enabled !== false
        : nativeConnected || (await this.composioActive(owner));
    if (this.config.mode === "live" && !nativeConnected && connected) {
      // Managed connectors: read Gmail/Calendar through Composio's proxy.
      const [mailList, events] = await Promise.all([
        wantMail ? this.composioMail(owner, query) : Promise.resolve([] as Mail[]),
        wantEvents ? this.composioEvents(owner) : Promise.resolve([] as CalendarEvent[]),
      ]);
      const mail = wantMail ? await this.cacheMail(owner, mailList, "composio") : ([] as Mail[]);
      for (const event of events) await this.db.put(owner, "events", event);
      return { mail, events, connected: true };
    }
    if (this.config.mode === "live" && nativeConnected) {
      const connection = await this.connection(owner);
      if (!connection) throw new AppError("Google is disconnected", 409);
      const google = this.google(owner, connection.id);
      const [mailResult, eventResult] = await Promise.all([
        wantMail ? google.listMail(query) : Promise.resolve([] as Mail[]),
        wantEvents ? google.listEvents() : Promise.resolve([] as CalendarEvent[]),
      ]);
      mail = mailResult;
      events = eventResult;
      if (wantMail) mail = await this.cacheMail(owner, mail, connection.id);
      for (const event of events) await this.db.put(owner, "events", event);
    } else if (this.config.mode === "sample" && connected) {
      if (wantMail) {
        mail = await this.db.list<Mail>(owner, "mail");
        if (query)
          mail = mail.filter((m) =>
            `${m.sender} ${m.subject} ${m.body}`.toLowerCase().includes(query.toLowerCase()),
          );
      }
      if (wantEvents) events = await this.db.list<CalendarEvent>(owner, "events");
    }
    return { mail, events, connected };
  }

  async snapshot(owner: string, query?: string): Promise<Workspace> {
    const { mail, events, connected } = await this.sourceSections(owner, true, true, query);
    const tokens = this.config.mode === "live" ? await this.googleAuth.tokens(owner) : null;
    return {
      mode: this.config.mode,
      profile: {
        name: this.config.mode === "sample" ? "Alex" : "You",
        email: tokens?.account ?? (this.config.mode === "sample" ? "alex@example.com" : ""),
      },
      mail: mail.sort((a, b) => b.date.localeCompare(a.date)),
      events: events.sort((a, b) => a.start.localeCompare(b.start)),
      files: await this.files.list(owner),
      browsers: await this.db.list<BrowserSession>(owner, "browsers"),
      actions: await this.db.list<ActionProposal>(owner, "actions"),
      activity: await this.db.list<ActivityEntry>(owner, "activity"),
      connections: [
        {
          id: "google",
          name: "Google",
          status: connected
            ? this.config.mode === "sample"
              ? "sample"
              : "connected"
            : "disconnected",
          account:
            tokens?.account ?? (this.config.mode === "sample" ? "alex@example.com" : undefined),
          capabilities:
            this.config.mode === "sample" ? ["Gmail", "Calendar"] : (tokens?.scopes ?? []),
        },
        {
          id: "browser",
          name: "Browser",
          status: this.config.workerUrl && this.config.workerToken ? "connected" : "unconfigured",
          capabilities: ["Persistent sessions", "PDF downloads"],
        },
      ],
      runtime: {
        provider: this.config.agentBackend === "sample" ? "sample" : "model",
        configured: agentConfigured(this.config),
      },
    };
  }

  async sectionSnapshot(
    owner: string,
    section: "mail" | "calendar" | "files" | "all",
  ): Promise<{ mail?: Mail[]; events?: CalendarEvent[]; files?: Omit<Artifact, "url">[] }> {
    const wantMail = section === "mail" || section === "all";
    const wantEvents = section === "calendar" || section === "all";
    const wantFiles = section === "files" || section === "all";
    const { mail, events } =
      wantMail || wantEvents
        ? await this.sourceSections(owner, wantMail, wantEvents)
        : { mail: [], events: [] };
    const files = wantFiles
      ? (await this.files.list(owner)).map(({ url: _url, ...file }) => file)
      : undefined;
    return {
      mail: wantMail ? mail.sort((a, b) => b.date.localeCompare(a.date)) : undefined,
      events: wantEvents ? events.sort((a, b) => a.start.localeCompare(b.start)) : undefined,
      files,
    };
  }
  /** The connector client is optional wiring; these paths need it. */
  private requireConnectors(): Connectors {
    if (!this.connectors) throw new AppError("Managed connectors are not wired up", 503);
    return this.connectors;
  }
  /**
   * The identity of whichever mail/calendar source backs this owner: the
   * native Google connection id, or "composio" when a managed connection is
   * active. Task preparation pins this so a mid-task account change still
   * invalidates prepared actions, while the managed path validates cleanly.
   */
  async sourceConnectionId(owner: string): Promise<string | null> {
    if (this.config.mode === "live" && !(await this.googleAuth.tokens(owner))) {
      if (await this.composioActive(owner)) return "composio";
      return null;
    }
    return (await this.connection(owner))?.id ?? null;
  }
  private async composioActive(owner: string): Promise<boolean> {
    if (!this.connectors?.configured()) return false;
    return (
      (await this.connectors.active(owner, "gmail")) ||
      (await this.connectors.active(owner, "googlecalendar"))
    );
  }
  /** Map a Gmail API message (metadata form) onto the app's Mail shape. */
  private gmailToMail(detail: {
    id: string;
    threadId: string;
    snippet?: string;
    payload?: { headers?: { name: string; value: string }[] };
  }): Mail {
    const header = (name: string) =>
      detail.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
    const from = header("from");
    return {
      id: detail.id,
      threadId: detail.threadId,
      from,
      sender: from.replace(/.*[<\s]/, "").replace(/>$/, ""),
      to: header("to").split(/,\s*/).filter(Boolean),
      subject: header("subject") || "(no subject)",
      body: detail.snippet ?? "",
      date: header("date") || new Date(0).toISOString(),
      unread: false,
      label: "Gmail · Composio",
      attachments: [],
    };
  }
  /** One Gmail thread through Composio's proxy. */
  private async composioThread(owner: string, id: string): Promise<Mail[]> {
    if (!(await this.requireConnectors().active(owner, "gmail"))) return [];
    const thread = (await this.requireConnectors().proxy(
      owner,
      "gmail",
      "GET",
      `gmail/v1/users/me/threads/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`,
    )) as {
      messages?: Parameters<WorkspaceService["gmailToMail"]>[0][];
    };
    return (thread?.messages ?? []).slice(0, 20).map((m) => this.gmailToMail(m));
  }
  /** Recent Gmail threads through Composio's proxy; credentials stay at Composio. */
  private async composioMail(owner: string, query?: string): Promise<Mail[]> {
    if (!(await this.requireConnectors().active(owner, "gmail"))) return [];
    const params = new URLSearchParams({ maxResults: "15" });
    if (query) params.set("q", query);
    const list = (await this.requireConnectors().proxy(
      owner,
      "gmail",
      "GET",
      `gmail/v1/users/me/messages?${params}`,
    )) as { messages?: { id: string; threadId: string }[] } | undefined;
    const mail: Mail[] = [];
    for (const message of (list?.messages ?? []).slice(0, 10)) {
      const detail = (await this.requireConnectors().proxy(
        owner,
        "gmail",
        "GET",
        `gmail/v1/users/me/messages/${encodeURIComponent(message.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`,
      )) as {
        id: string;
        threadId: string;
        snippet?: string;
        payload?: { headers?: { name: string; value: string }[] };
      };
      mail.push(this.gmailToMail(detail));
    }
    return mail;
  }
  /** Calendar events through Composio's proxy, defaulting to the coming week. */
  private async composioEvents(
    owner: string,
    options: { timeMin?: string; timeMax?: string } = {},
  ): Promise<CalendarEvent[]> {
    if (!(await this.requireConnectors().active(owner, "googlecalendar"))) return [];
    const timeMin = options.timeMin ?? new Date().toISOString();
    const timeMax = options.timeMax ?? new Date(Date.now() + 7 * 86400_000).toISOString();
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "25",
    });
    const list = (await this.requireConnectors().proxy(
      owner,
      "googlecalendar",
      "GET",
      // The gateway proxy resolves relative endpoints against the toolkit's
      // API base; Google's base needs the absolute URL here.
      `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`,
    )) as {
      items?: {
        id: string;
        summary?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
        location?: string;
        description?: string;
        attendees?: { email: string }[];
      }[];
    };
    return (list?.items ?? []).map((item) => ({
      id: item.id,
      calendarId: "primary",
      title: item.summary ?? "(untitled)",
      start: item.start?.dateTime ?? item.start?.date ?? timeMin,
      end: item.end?.dateTime ?? item.end?.date ?? timeMin,
      allDay: Boolean(item.start?.date && !item.start?.dateTime),
      timeZone: "UTC",
      location: item.location ?? "",
      description: item.description ?? "",
      attendees: (item.attendees ?? []).map((a) => a.email),
    }));
  }
  /** Execute a reviewed write through Composio; the review already happened. */
  /** RFC 2822 message for the Gmail API, base64url-encoded. */
  private gmailRaw(draft: { to: string[]; subject: string; body: string }): string {
    const boundary = `openmuse-${Date.now()}`;
    const body = `--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${draft.body}\r\n--${boundary}--`;
    return Buffer.from(
      `To: ${draft.to.join(", ")}\r\nSubject: ${draft.subject}\r\nContent-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n${body}`,
    ).toString("base64url");
  }
  /**
   * Save a draft in the connected mailbox (a private, reversible write — no
   * review needed; sending is what requires approval).
   */
  async saveDraft(
    owner: string,
    draft: { to: string[]; subject: string; body: string },
  ): Promise<{ id: string }> {
    if (this.config.mode !== "live" || !(await this.composioActive(owner)))
      throw new AppError("Saving drafts needs a managed Gmail connection", 409);
    const result = (await this.requireConnectors().proxy(
      owner,
      "gmail",
      "POST",
      "gmail/v1/users/me/drafts",
      { message: { raw: this.gmailRaw(draft) } },
    )) as { id?: string };
    return { id: result?.id ?? "" };
  }
  private async composioExecute(owner: string, input: ProposalInput): Promise<string> {
    if (input.kind === "email.send") {
      const draft = input.data;
      await this.requireConnectors().proxy(
        owner,
        "gmail",
        "POST",
        "gmail/v1/users/me/messages/send",
        {
          raw: this.gmailRaw(draft),
        },
      );
      return "Sent via Gmail (managed connection)";
    }
    if (input.kind === "calendar.create" || input.kind === "calendar.update") {
      const event = {
        summary: input.data.title,
        start: { dateTime: input.data.start },
        end: { dateTime: input.data.end },
        description: input.data.description,
        location: input.data.location,
      };
      if (input.kind === "calendar.create")
        await this.requireConnectors().proxy(
          owner,
          "googlecalendar",
          "POST",
          "calendar/v3/calendars/primary/events",
          event,
        );
      else
        await this.requireConnectors().proxy(
          owner,
          "googlecalendar",
          "PATCH",
          `calendar/v3/calendars/primary/events/${encodeURIComponent(input.data.eventId)}`,
          event,
        );
      return `Saved to Google Calendar (managed connection)`;
    }
    if (input.kind === "calendar.delete") {
      await this.requireConnectors().proxy(
        owner,
        "googlecalendar",
        "DELETE",
        `calendar/v3/calendars/primary/events/${encodeURIComponent(input.data.eventId)}`,
      );
      return "Removed from Google Calendar (managed connection)";
    }
    throw new AppError("This action kind has no managed-connector path", 422);
  }
  async prepare(owner: string, input: ProposalInput, connectionId?: string) {
    if (input.kind === "gateway.tool") return { input };
    if (input.kind === "email.send") {
      for (const id of input.data.attachmentIds) await this.files.get(owner, id);
      return { input };
    }
    if (input.kind === "calendar.create" || this.config.mode === "sample") return { input };
    const reviewed = await this.google(owner, connectionId).reviewEvent(
      input.data.calendarId,
      input.data.eventId,
    );
    return {
      input:
        input.kind === "calendar.delete"
          ? { ...input, data: { ...input.data, title: reviewed.event.title } }
          : input,
      target: reviewed.event,
      targetVersion: reviewed.version,
    };
  }
  async execute(
    owner: string,
    input: ProposalInput,
    connectionId?: string,
    targetVersion?: string,
  ): Promise<string> {
    if (input.kind === "gateway.tool")
      throw new AppError("Gateway tool calls execute outside the connector paths", 422);
    if (this.config.mode === "sample") {
      if (input.kind === "email.send") {
        const id = randomUUID();
        await this.db.put(owner, "mail", {
          id,
          threadId: input.data.threadId ?? id,
          sender: "You",
          from: "alex@example.com",
          to: input.data.to,
          subject: input.data.subject,
          body: input.data.body,
          date: new Date().toISOString(),
          unread: false,
          label: "Sent · local",
          attachments: input.data.attachmentIds,
        });
        return `Saved to local sent mail · ${id}`;
      }
      if (input.kind === "calendar.delete") {
        await this.db.remove(owner, "events", input.data.eventId);
        return "Removed from local calendar";
      }
      const id = input.kind === "calendar.update" ? input.data.eventId : randomUUID();
      await this.db.put(owner, "events", { ...input.data, id });
      return `Saved to local calendar · ${id}`;
    }
    // Managed connectors: sends and calendar writes go through Composio's
    // proxy, so the approval executes without any Google OAuth client here.
    if (this.config.mode === "live" && !(await this.googleAuth.tokens(owner))) {
      const toolkit = input.kind === "email.send" ? "gmail" : "googlecalendar";
      if (await this.connectors?.active(owner, toolkit)) return this.composioExecute(owner, input);
      throw new AppError("Google is disconnected", 409);
    }
    const tokens = await this.googleAuth.tokens(owner);
    if (!tokens) throw new AppError("Google is disconnected", 409);
    const capability = input.kind === "email.send" ? "gmail.send" : "calendar.events";
    if (!tokens.scopes.includes(`https://www.googleapis.com/auth/${capability}`))
      throw new AppError("Enable Google write access in Connections before approving", 403);
    if (tokens.connectionId !== connectionId)
      throw new AppError("Google account or connection changed. Prepare a new action.", 409);
    const google = this.google(owner, connectionId);
    if ((input.kind === "calendar.update" || input.kind === "calendar.delete") && !targetVersion)
      throw new AppError(
        "This calendar review predates target-version checks. Prepare a new review.",
        409,
      );
    if (input.kind === "email.send") {
      const attachments = await Promise.all(
        input.data.attachmentIds.map(async (id) => {
          const file = await this.files.get(owner, id);
          return {
            name: file.name,
            mimeType: file.mimeType,
            bytes: await this.files.bytes(owner, id),
          };
        }),
      );
      const receipt = await google.sendEmail(input.data, attachments);
      return `Gmail sent message · ${receipt.id}`;
    }
    if (input.kind === "calendar.delete") {
      await google.deleteEvent(input.data.calendarId, input.data.eventId, targetVersion);
      await this.db.remove(owner, "events", input.data.eventId);
      return `Deleted Google Calendar event · ${input.data.eventId}`;
    }
    const event =
      input.kind === "calendar.create"
        ? await google.createEvent(input.data)
        : await google.updateEvent(input.data.eventId, input.data, targetVersion);
    await this.db.put(owner, "events", event);
    return `Google Calendar event · ${event.id}`;
  }
  async importAttachment(owner: string, reference: string): Promise<Artifact> {
    const connection = await this.connection(owner);
    if (!connection) throw new AppError("Google is disconnected", 409);
    const cached = await this.db.get<{ artifactId: string; connectionId?: string }>(
      owner,
      "imports",
      reference,
    );
    if (cached && cached.connectionId === connection.id)
      return this.files.signed(owner, await this.files.get(owner, cached.artifactId));
    const [messageId, attachmentId, filename] = reference.split(":");
    if (!messageId || !attachmentId || !filename)
      throw new AppError("Attachment reference is invalid");
    const message = await this.db.get<Mail & { connectionId?: string }>(owner, "mail", messageId);
    if (!message?.attachments.includes(reference) || message.connectionId !== connection.id)
      throw new AppError("Attachment not found. Refresh the current account's inbox.", 404);
    const file = await this.files.import(
      owner,
      decodeURIComponent(filename),
      await this.google(owner, connection.id).getAttachment(messageId, attachmentId),
      `Gmail · ${message.subject}`,
      undefined,
      JSON.stringify(["attachment", connection.id, reference]),
    );
    await this.db.put(owner, "imports", {
      id: reference,
      artifactId: file.id,
      connectionId: connection.id,
    });
    return file;
  }
}
