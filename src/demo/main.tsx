import "@fontsource-variable/ibm-plex-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "../app/app.css";
import "./demo.css";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../app/App.tsx";
import { newId, Session, SessionProvider } from "../app/session.tsx";
import { MemoryStore } from "../client/store.ts";
import { DemoNetwork } from "./network.ts";

const server = new Worker(new URL("./server.worker.ts", import.meta.url), { type: "module" });

/** One laptop. Its disk outlives a crash; the session does not. */
class Laptop {
  readonly name: string;
  readonly network: DemoNetwork;
  private readonly userId: string;
  private readonly disk = new MemoryStore(newId());

  constructor(userId: string, name: string) {
    this.userId = userId;
    this.name = name;
    this.network = new DemoNetwork(server, userId);
  }

  async boot(): Promise<Session> {
    const session = new Session({ userId: this.userId, store: this.disk, transport: this.network });
    await session.client.load();
    session.client.start();
    return session;
  }
}

const laptops = [new Laptop("demo-u0", "Asha"), new Laptop("demo-u1", "Ravi")];

function Screen({ laptop }: { laptop: Laptop }) {
  const [session, setSession] = useState<Session | null>(null);
  const [online, setOnline] = useState(true);
  const [slow, setSlow] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void laptop.boot().then(setSession);
  }, [laptop]);

  return (
    <section className="laptop">
      <header>
        <b>{laptop.name}'s laptop</b>
        <button role="switch" aria-checked={online} className="toggle" onClick={() => {
          laptop.network.setPlugged(!online);
          if (!online) session?.client.retryNow();
          setOnline(!online);
        }}><i />{online ? "Online" : "Offline"}</button>
        <button aria-pressed={slow} onClick={() => { laptop.network.latency = slow ? 40 : 1200; setSlow(!slow); }}>Slow network</button>
        <button onClick={() => {
          session?.client.stop();
          setSession(null);
          setTimeout(() => void laptop.boot().then(setSession), 700);
        }}>Cut the power</button>
      </header>
      <div className="screen">{session ? <SessionProvider value={session}><App key={session.client.options.site} /></SessionProvider> : <p className="dark">{started.current ? "Starting up" : ""}</p>}</div>
    </section>
  );
}

function Demo() {
  return (
    <>
      <header className="intro">
        <h1>Driftless</h1>
        <p>Two laptops, one server, all inside this page. Take one offline, edit the same issue on both, then bring it back. <b>Orange</b> means only that laptop knows.</p>
      </header>
      <div className="desk">{laptops.map((laptop) => <Screen key={laptop.name} laptop={laptop} />)}</div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Demo />);
