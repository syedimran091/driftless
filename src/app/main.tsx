import "@fontsource-variable/ibm-plex-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "./app.css";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { openStore } from "../client/store-idb.ts";
import { shareBetweenTabs } from "../client/tabs.ts";
import { webSocketTransport } from "../client/transport-ws.ts";
import { App } from "./App.tsx";
import { Face } from "./parts.tsx";
import { newId, Session, SessionProvider } from "./session.tsx";

interface Person { id: string; name: string; hue: number }

async function open(userId: string): Promise<Session> {
  const name = `driftless-${userId}`;
  const session = new Session({ userId, store: await openStore(name, newId), transport: webSocketTransport(location.origin) });
  await shareBetweenTabs(session.client, name, (state) => session.status.set({ ...session.client.status, state }));
  addEventListener("online", () => session.client.retryNow());
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && session.client.retryNow());
  return session;
}

/** Remembers who was signed in, so that the app opens with no network at all. */
const LAST = "driftless-user";

function Root() {
  const [session, setSession] = useState<Session | null>(null);
  const [people, setPeople] = useState<Person[] | null>(null);
  useEffect(() => {
    const last = localStorage.getItem(LAST);
    if (last) void open(last).then(setSession);
    else void fetch("/api/people").then((r) => r.json()).then((body: { people: Person[] }) => setPeople(body.people));
  }, []);

  if (session) return <SessionProvider value={session}><App /></SessionProvider>;
  if (!people) return null;
  return (
    <div className="sign-in">
      <h1>Driftless</h1>
      <p>Pick who you are. Open a second browser as someone else to watch the two stay in step.</p>
      {people.map((person) => (
        <button key={person.id} onClick={async () => {
          const response = await fetch(`/api/sign-in?as=${encodeURIComponent(person.id)}`, { method: "POST" });
          if (!response.ok) return;
          localStorage.setItem(LAST, person.id);
          setSession(await open(person.id));
        }}><Face user={person} size={28} />{person.name}</button>
      ))}
    </div>
  );
}

if (import.meta.env.PROD) void navigator.serviceWorker?.register("/sw.js");

createRoot(document.getElementById("root")!).render(<StrictMode><Root /></StrictMode>);
