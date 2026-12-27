// Where the money went: the stored payments of a few accounts drawn as a money ring around the busiest one, in one currency, with the same
// payments as a table. Used by the payment and the case pages. Source: GET /api/v2/transactions.
import {useEffect, useState} from "react";
import {api, ApiError} from "../lib/api";
import {money} from "../lib/alerts";
import {hubOf, type Pay} from "../lib/ring";
import {ErrorState, Loading} from "../components/States";
import {EmptyArt, MoneyRing, RingTable} from "../components/Ring";

type Acct = {bank: string; account: string};
const key = (b: unknown, a: unknown) => `${b ?? "?"}:${a ?? "?"}`;
const minutes = (t: string) => Date.parse(t.replace(" ", "T") + (t.length <= 16 ? ":00Z" : "Z")) / 60000;

/** The payments between the accounts and their neighbours in the most used currency (or `currency`), the times in minutes from the first. */
export function paysOf(rows: any[], currency?: string) {
  const seen = [...new Map(rows.map((r) => [r.id, r])).values()].filter((r) => typeof r.amount === "number" && Number.isFinite(minutes(String(r.timestamp ?? ""))));
  const n = new Map<string, number>();
  for (const r of seen) n.set(r.currency, (n.get(r.currency) ?? 0) + 1);
  const cur = currency ?? [...n].sort((a, b) => b[1] - a[1])[0]?.[0], mine = seen.filter((r) => r.currency === cur);
  const first = Math.min(...mine.map((r) => minutes(r.timestamp)));
  const pays: Pay[] = mine.map((r) => ({from: key(r.from_bank, r.from_account), to: key(r.to_bank, r.to_account), amount: r.amount, at: minutes(r.timestamp) - first}));
  return {pays, currency: cur, zero: first * 60000, other: seen.length - mine.length};
}

export function MoneyMap({accounts, currency, tall, always = []}: {accounts: Acct[]; currency?: string; tall?: boolean; /** payments to draw even when the newest ones do not hold them */ always?: any[]}) {
  const [got, setGot] = useState<{rows: any[]; cut: string[]} | {error: string} | null>(null);
  const [again, setAgain] = useState(0), ask = JSON.stringify(accounts);
  useEffect(() => {
    let live = true;
    setGot(null);
    Promise.all((JSON.parse(ask) as Acct[]).map((x) => api(`/v2/transactions?${new URLSearchParams({account: x.account, bank: x.bank, limit: "200"})}`)))
      .then((r) => live && setGot({rows: r.flatMap((x) => x.transactions ?? []),
        cut: r.flatMap((x, i) => { const a = JSON.parse(ask)[i], n = x.transactions?.length ?? 0; return x.total > n ? [`the newest ${n} of ${x.total.toLocaleString("en-US")} payments of ${key(a.bank, a.account)}`] : []; })}), (e) => live && setGot({error: e instanceof ApiError ? e.explain : String(e?.message ?? e)}));
    return () => { live = false; };
  }, [ask, again]);
  if (!got) return <Loading label="Reading the stored payments…" rows={4} />;
  if ("error" in got) return <ErrorState what="The payments around this could not be loaded." text={got.error} onRetry={() => setAgain(again + 1)} />;
  const all = paysOf([...got.rows, ...always], currency), hub = hubOf(all.pays, new Set(accounts.map((x) => key(x.bank, x.account)))), mine = all.pays.filter((p) => (p.to === hub) !== (p.from === hub));
  if (!hub || !mine.length) return <div className="quiet"><EmptyArt /><p>No stored payment shows money moving here.</p></div>;
  const amount = (n: number) => money(n, all.currency);
  return (
    <div className="money-map">
      <MoneyRing pays={mine} hub={hub} zero={all.zero} amount={amount} partial tall={tall} />
      <RingTable pays={mine} zero={all.zero} amount={amount} />
      <p className="small muted">Stored payments around <span className="mono">{hub}</span> in {all.currency}, times in UTC. A payment that was not stored is not in the picture.{all.other > 0 && ` ${all.other} in other currencies are left out.`}{got.cut.length > 0 && <b> Only {got.cut.join(" and ")} are counted.</b>}</p>
      <p className="src cap">Source: GET /api/v2/transactions, at most 200 payments per account</p>
    </div>);
}
