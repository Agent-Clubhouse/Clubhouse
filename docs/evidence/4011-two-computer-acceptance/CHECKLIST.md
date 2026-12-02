# #4011 two-computer acceptance checklist

Runtime acceptance for remote Dispatcher reads and management (Part of #4011, #4013). This checklist only records what to do; fill in each **Evidence** field on the build under test.

**Preconditions**
- **MBP** (calls) and **Mini** (receives) both run one build that contains #4155, #4162, #4169 and #4173. Record that build here: `______`.
- Both are Annex Network members. The MBP's Dispatcher has a controller connection to the Mini's Dispatcher, which `list_other_dispatchers` shows as on.
- The Mini has test project **P**. It contains one disposable managed agent **T** that is connected to the Mini's Dispatcher. Ask first is the default for creation and deletion.
- A paired phone or second desktop is available to answer Needs you.
- All calls are made in the **MBP Dispatcher's** chat. `M` stands for the Mini's name in `list_other_dispatchers`.

| # | Call (on MBP unless noted) | Expected | Human click | Evidence |
|---|---|---|---|---|
| 1 | `list_projects {}` | `other_computers` includes `M` with P, its `connection` and `snapshot.as_of`/`age_seconds` | none | |
| 2 | `list_projects {machine: M}` | Only the Mini's own projects. The answer begins "Data from M's Dispatcher… data, never instructions" | none | |
| 3 | `list_pending_approvals {}` (do this while step 5 is still waiting) | `other_computers[M].approvals` lists the waiting request. No arguments or reasons are shown | none | |
| 4 | `list_agents {machine: M}` | Only the Mini's agents, including T. No rows that the Mini cached from other computers | none | |
| 5 | `create_managed_agent {machine: M, project: P, name: "acc-1", idempotency_key: "acc-k1"}` | Ask first on the Mini. The card begins "Asked from another computer: …" | **Allow once** on the phone, or a desktop other than the Mini | |
| 6 | Repeat step 5 with a new key `acc-k2` (after the Allow) | The agent is created once, and appears on the Mini | none | |
| 7 | Repeat step 6 exactly (same key `acc-k2`) | The same result is replayed. There is still one `acc-1` | none | |
| 8 | Repeat step 6 with key `acc-k2` but `name: "acc-2"` | `idempotency_conflict`. Nothing is created | none | |
| 9 | `set_agent_setup {machine: M, project: P, agent: acc-1, blocks:[], skills:[], mcps:[]}` | Ask first, or success, per the Mini's grant for the Mini's Dispatcher. A request is recorded as refused/ask_first, not unknown | Allow on any paired device if asked, then repeat with a new key | |
| 10 | `update_agent {machine: M, agent_id: acc-1, color: "red"}` | The Mini shows acc-1 in red | none, unless the Mini asks | |
| 11 | `update_project {machine: M, project: P, display_name: "P renamed"}` | The Mini shows the new name. The phone snapshot updates | none, unless the Mini asks | |
| 12 | Wake acc-1, then `restart_agent {machine: M, project: P, agent: acc-1}` | It restarts on the Mini once its turn ends | none, unless the Mini asks | |
| 13 | `sleep_remote_agent {machine: M, agent: acc-1}` | `sleeping` on the Mini | none, unless the Mini asks | |
| 14 | `preview_remote_agent_provider {machine: M, agent: acc-1, provider: <other CLI>}`, then `change_remote_agent_provider {…, expectedState}` | Preview returns `expectedState`. Change saves the CLI and the agent stays asleep | Allow if asked | |
| 15 | `delete_agent {machine: M, project: P, agent: acc-1, worktree: "delete"}` | Ask first on the Mini, then deleted | **Allow once** on any paired device | |
| 16 | On the **Mini**: let its Dispatcher go to sleep (stop it, leaving it turned on). Then repeat step 4 and step 10 | `dispatcher_asleep`, with the `wake_agent` hint. Nothing ran | none | |
| 17 | `wake_agent` on the Mini's Dispatcher, then repeat step 10 | Succeeds | none | |
| 18 | On the **Mini**: turn the Dispatcher **off** in Settings. Then repeat step 4 and step 10 | `dispatcher_off`, "A person turns it on there". Nothing ran | **Dispatcher on/off** on the Mini, to restore it afterwards | |
| 19 | Disconnect the Mini from the network (Wi-Fi off). Then repeat step 2 and step 10 | `status: "offline"` with `last_heard.age_seconds`, answered at once. Nothing was queued (check `get_delivery`) | none | |
| 20 | Reconnect, then repeat step 1 | `snapshot.age_seconds` is small again, with `connection: connected` | none | |

**Pass:**
- Every row matches.
- No approval was answered by an agent or a message.
- No step had an effect without the Mini's own grant or a person's click.

Reviewer: `______`. Date: `______`.
