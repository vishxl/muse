import { Check, Hand } from "lucide-react-native";
import { useState } from "react";
import { Linking, Text, View } from "react-native";
import { Button, Card, ErrorNotice, s } from "./ui";
import { useWorkspace } from "./workspace";

/** Takeover handoff from request_human_takeover: reason, live view, release. */
export function TakeoverToolCard({ result }: { result?: unknown }) {
  const { api } = useWorkspace();
  const value = resultValue2(result);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  if (!value) return null;
  const liveView = value.liveViewUrl ?? undefined;
  const release = async () => {
    if (!value.threadId) return;
    setBusy(true);
    try {
      await api.request(`/api/threads/${value.threadId}/takeover/release`, { reason: "done" });
      setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The release failed.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <View style={[s.row, { gap: 10 }]}>
        <Hand size={21} color="#A7AAAC" />
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[s.text, { fontWeight: "600" }]}>Human takeover</Text>
          <Text style={s.small}>{value.reason ?? "Finish the step in the live view."}</Text>
        </View>
      </View>
      {liveView ? (
        <Button icon={Hand} onPress={() => void Linking.openURL(liveView)}>
          Open live view
        </Button>
      ) : null}
      <ErrorNotice error={error} />
      {done ? (
        <Button icon={Check} disabled onPress={() => {}}>
          Finished — reply to continue
        </Button>
      ) : (
        <Button primary icon={Check} disabled={busy} onPress={() => void release()}>
          {busy ? "Finishing…" : "I'm done"}
        </Button>
      )}
    </Card>
  );
}

function resultValue2(result: unknown) {
  if (typeof result !== "string") return undefined;
  try {
    const parsed = JSON.parse(result) as {
      handedOff?: boolean;
      threadId?: string;
      reason?: string;
      liveViewUrl?: string | null;
    };
    return parsed.handedOff ? parsed : undefined;
  } catch {
    return undefined;
  }
}
