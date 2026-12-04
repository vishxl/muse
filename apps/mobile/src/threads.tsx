import {
  Archive,
  CalendarDays,
  FileText,
  MessageCircle,
  Monitor,
  Plus,
  RefreshCw,
  Settings2,
} from "lucide-react-native";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useAgentWorkspace } from "./agent-workspace";
import { RestThreadListClient, type ThreadSummary } from "./api";
import { Button, colors, ErrorNotice, Field, LinkRow, Sheet, s } from "./ui";
import { useWorkspace } from "./workspace";

function newThreadId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export type Selection = { id: string; existing: boolean };
const ThreadContext = createContext<{
  selection: Selection;
  visited: Selection[];
  mainId: string;
  loading: boolean;
  error: string;
  retry: () => void;
  select: (selection: Selection) => void;
  start: () => void;
  claimPrompt: (id: number) => boolean;
} | null>(null);
export function ThreadsProvider({ children }: { children: ReactNode }) {
  const { navigate, api } = useWorkspace();
  const handledPrompt = useRef(0);
  const [selection, setSelection] = useState<Selection>({ id: "local", existing: false });
  const [visited, setVisited] = useState<Selection[]>([]);
  const [mainId, setMainId] = useState("local");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void api
      .request<{ threadId: string; existing: boolean }>("/api/main-thread")
      .then((main) => {
        if (!active) return;
        const next = { id: main.threadId, existing: main.existing };
        setMainId(next.id);
        setSelection(next);
        setVisited([next]);
        setLoading(false);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [api, attempt]);
  function select(next: Selection) {
    setSelection(next);
    setVisited((items) => (items.some((item) => item.id === next.id) ? items : [...items, next]));
    navigate("chat");
  }
  return (
    <ThreadContext.Provider
      value={{
        claimPrompt: (id) => {
          if (handledPrompt.current === id) return false;
          handledPrompt.current = id;
          return true;
        },
        mainId,
        visited,
        loading,
        error,
        retry: () => setAttempt((n) => n + 1),
        selection,
        select,
        start: () => select({ id: newThreadId(), existing: false }),
      }}
    >
      {children}
    </ThreadContext.Provider>
  );
}
export function useMuseThread() {
  const context = useContext(ThreadContext);
  if (!context) throw new Error("Threads provider is unavailable");
  return context;
}
/** The thread list, replacing the hosted thread-list hook. */
function useThreadList() {
  const { api } = useWorkspace();
  // Memoized: a fresh client each render would re-trigger the list effect below forever.
  const client = useMemo(() => new RestThreadListClient(api), [api]);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [isLoading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetchMoreError, setFetchMoreError] = useState<string | null>(null);
  const [isMutating, setMutating] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void client
      .list({ includeArchived: true, limit: 20 })
      .then((page) => {
        if (!active) return;
        setThreads(page.threads);
        setCursor(page.nextCursor ?? null);
        setLoading(false);
      })
      .catch((e) => {
        if (active) {
          setError(e instanceof Error ? e.message : String(e));
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [client, attempt]);
  async function fetchMore() {
    if (cursor === null || isLoading) return;
    setFetchMoreError(null);
    try {
      const page = await client.list({ includeArchived: true, limit: 20, cursor });
      setThreads((items) => [...items, ...page.threads]);
      setCursor(page.nextCursor ?? null);
    } catch (e) {
      setFetchMoreError(e instanceof Error ? e.message : String(e));
    }
  }
  async function mutate(action: () => Promise<void>) {
    setMutating(true);
    try {
      await action();
      setAttempt((n) => n + 1);
    } finally {
      setMutating(false);
    }
  }
  return {
    threads,
    isLoading,
    error,
    fetchMoreError,
    hasMoreThreads: cursor !== null,
    isMutating,
    refetchThreads: () => setAttempt((n) => n + 1),
    fetchMore,
    mutate,
    client,
  };
}
export function ThreadsSheet({ onClose }: { onClose: () => void }) {
  const {
    selection,
    visited,
    mainId,
    loading,
    error: mainError,
    retry,
    select,
    start,
  } = useMuseThread();
  const { workspace, open, navigate, refresh } = useWorkspace();
  const threads = useThreadList();
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [archived, setArchived] = useState(false);
  async function mutate(action: () => Promise<void>) {
    setError("");
    try {
      await action();
      threads.refetchThreads();
      setEditing(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  function go(section: "calendar" | "files" | "apps") {
    onClose();
    navigate(section);
  }
  return (
    <Sheet
      title="OpenMuse"
      subtitle={workspace.mode === "sample" ? "Your workspace" : workspace.profile.name}
      onClose={onClose}
    >
      <View style={{ gap: 14 }}>
        {loading ? (
          <>
            <ErrorNotice error={mainError} />
            {mainError ? (
              <Button onPress={retry}>Retry main chat</Button>
            ) : (
              <ActivityIndicator color={colors.blueDark} />
            )}
          </>
        ) : (
          <>
            <LinkRow
              icon={MessageCircle}
              title="Main chat"
              detail="Your ongoing conversation"
              onPress={() => {
                select({ id: mainId, existing: true });
                onClose();
              }}
            />
            <Button
              primary
              icon={Plus}
              onPress={() => {
                start();
                onClose();
              }}
            >
              New side chat
            </Button>
            <View style={[s.between, { marginTop: 12 }]}>
              <Text style={s.heading}>Side chats</Text>
              <Button small onPress={() => setArchived(!archived)}>
                {archived ? "Show active" : "Archived"}
              </Button>
            </View>
            {threads.isLoading && <ActivityIndicator color={colors.blueDark} />}
            <ErrorNotice error={error || threads.error || ""} />
            {threads.error && (
              <Button small onPress={threads.refetchThreads}>
                Retry conversations
              </Button>
            )}
            {!archived &&
              visited
                .filter(
                  (item) =>
                    item.id !== mainId && !threads.threads.some((saved) => saved.id === item.id),
                )
                .map((item, index) => (
                  <LinkRow
                    key={item.id}
                    icon={MessageCircle}
                    title={`Side chat ${index + 1}`}
                    detail="Open in this app"
                    onPress={() => {
                      select(item);
                      onClose();
                    }}
                  />
                ))}
            {threads.threads
              .filter((thread) => thread.id !== mainId && thread.archived === archived)
              .map((thread) => (
                <View
                  key={thread.id}
                  style={{
                    paddingVertical: 12,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.line,
                    gap: 10,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Open conversation: ${thread.name || "Untitled conversation"}`}
                    accessibilityState={{ selected: selection.id === thread.id }}
                    onPress={() => {
                      select({ id: thread.id, existing: true });
                      onClose();
                    }}
                    style={[s.row, { gap: 10 }]}
                  >
                    <MessageCircle size={19} color={colors.text} />
                    <Text style={[s.text, { flex: 1 }]}>
                      {thread.name || "Untitled conversation"}
                    </Text>
                  </Pressable>
                  {editing === thread.id && (
                    <Field label="Conversation name" value={name} onChangeText={setName} />
                  )}
                  {editing === thread.id && <AgentPicker threadId={thread.id} />}
                  <View style={[s.row, { gap: 8 }]}>
                    <Button
                      small
                      disabled={threads.isMutating || (editing === thread.id && !name.trim())}
                      onPress={() => {
                        if (editing === thread.id)
                          void mutate(() => threads.client.rename(thread.id, name.trim()));
                        else {
                          setEditing(thread.id);
                          setName(thread.name || "");
                        }
                      }}
                    >
                      {editing === thread.id ? "Save name" : "Rename"}
                    </Button>
                    <Button
                      small
                      icon={Archive}
                      disabled={threads.isMutating}
                      onPress={() =>
                        void mutate(() =>
                          thread.archived
                            ? threads.client.restore(thread.id)
                            : threads.client.archive(thread.id),
                        )
                      }
                    >
                      {thread.archived ? "Restore" : "Archive"}
                    </Button>
                  </View>
                </View>
              ))}
            {!threads.isLoading &&
              !threads.error &&
              !threads.threads.some(
                (thread) => thread.id !== mainId && thread.archived === archived,
              ) && (
                <Text style={s.muted}>
                  {archived
                    ? "No archived conversations."
                    : "Keep a separate topic here. Your main chat is always available."}
                </Text>
              )}
            <ErrorNotice error={threads.fetchMoreError ?? ""} />
            {threads.hasMoreThreads && (
              <Button small busy={threads.isMutating} onPress={threads.fetchMore}>
                Load more conversations
              </Button>
            )}
            <Text style={s.small}>
              Side chats keep their own conversation context. Your agent’s saved memory is shared.
            </Text>
          </>
        )}
        <View style={s.divider} />
        <LinkRow
          icon={Plus}
          title="Delegate task"
          detail="A plan, document, or spending summary"
          onPress={() => {
            onClose();
            open({ type: "delegate" });
          }}
        />
        <LinkRow
          icon={Monitor}
          title="Agent computer"
          detail="Browser, sessions and documents"
          onPress={() => {
            onClose();
            open({ type: "computer" });
          }}
        />
        <LinkRow icon={CalendarDays} title="Calendar" onPress={() => go("calendar")} />
        <LinkRow icon={FileText} title="Files" onPress={() => go("files")} />
        <LinkRow icon={Settings2} title="Apps & settings" onPress={() => go("apps")} />
        <Button small icon={RefreshCw} onPress={() => void mutate(refresh)}>
          Refresh workspace
        </Button>
      </View>
    </Sheet>
  );
}

/** Registry agent picker for one thread (milestone 1 follow-up): shown in the
 * ThreadsSheet beside rename. Writes via PATCH /api/threads/:id; null = default. */
function AgentPicker({ threadId }: { threadId: string }) {
  const { data } = useAgentWorkspace();
  const { api } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const agents = data?.agents ?? [];
  return (
    <View style={{ gap: 8 }}>
      {agents.map((agent) => (
        <Button
          key={agent.id}
          small
          disabled={busy}
          onPress={() => {
            setBusy(true);
            api
              .request(
                `/api/threads/${threadId}`,
                { agentId: agent.id === "default" ? null : agent.id },
                "PATCH",
              )
              .then(() => setBusy(false))
              .catch(() => {});
          }}
        >
          {agent.name}
        </Button>
      ))}
    </View>
  );
}
