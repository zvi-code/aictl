# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Parameterized KQL query library for Kusto v2 (Layout 15+).

Queries use canonical append-only facts and current-state materialized views with:
- Zero mutable ``project`` columns in join or summarize keys
- Automatic extent pruning via ``UniformRange(ts, 1d)`` and ``Hash(session_id, 64)``
- Strict typed parameters declared via ``declare query_parameters(...)``.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from types import MappingProxyType

from ..tables import TABLES
from ..view_functions import FACT_FUNCTIONS, with_functions


@dataclass(frozen=True, slots=True)
class QuerySpecV2:
    """Named parameterized KQL view against Kusto v2."""

    name: str
    description: str
    params: tuple[tuple[str, str], ...]  # (param_name, kql_type)
    kql: str
    is_mgmt: bool = False
    native_dynamic: bool = False
    default_limit: int = 100


_SCOPE = """
let in_window = (t:datetime, n:string) { t >= since and t < until and (isempty(node_filter) or n == node_filter) };
let session_key = (n:string,s:string) {strcat(strlen(n),':',n,s)};
let selected_tool = (t:string) {isempty(tool_filter) or t in (split(tool_filter,','))};
let selected_model = (m:string) {isempty(model_filter) or m == model_filter
    or (m startswith 'claude-' and replace_string(tolower(m),'.','-')==replace_string(tolower(model_filter),'.','-'))};
let paths = print p=iff(gettype(parse_json(project_filter))=='array',parse_json(project_filter),split(project_filter,','))
    | mv-expand p to typeof(string) | project project_key(trim(' ',p));
let projects = materialize(sessions_current | where isnotempty(project_filter) and not(coalesce(_deleted,false))
    | where isempty(node_filter) or node_id==node_filter
    | where project_key(project_path) in (paths) or project_key(git_root) in (paths) | project session_key(node_id,session_id));
let model_sessions = materialize(requests | where isnotempty(model_filter) and in_window(ts,node_id)
    | invoke dedup_requests() | where selected_tool(tool) and selected_model(model) | distinct session_key(node_id,session_id));
let scoped_sessions = sessions_current | where not(coalesce(_deleted,false)) and (isempty(node_filter) or node_id==node_filter)
    | where isempty(project_filter) or session_key(node_id,session_id) in (projects)
    | where selected_tool(tool)
    | where isempty(model_filter) or session_key(node_id,session_id) in (model_sessions);
"""


def _window_view(name: str, description: str, body: str, *, limit: int = 100, native_dynamic: bool = True,
                 extra: tuple[tuple[str, str, str], ...] = (), request_neighbors: str = "",
                 logical_edits: bool = False) -> QuerySpecV2:
    session = any(p == "sid" for p, _, _ in extra)
    params = (("since", "datetime", "datetime(2020-01-01)" if session else ""),
              ("until", "datetime", "datetime(9999-12-31)" if session else ""), ("node_filter", "string", "''"),
              ("project_filter", "string", "''"), ("tool_filter", "string", "''"), ("model_filter", "string", "''"),
              *extra, ("limit_rows", "long", str(limit)))
    declaration = ", ".join(f"{key}:{typ}" + (f"={default}" if default else "") for key, typ, default in params)
    facts = []
    for table, dedup in FACT_FUNCTIONS.items():
        if f"window_{table}" not in body:
            continue
        if table == "file_events" and logical_edits:
            # This reducer captures ingestion_time before invoking canonical dedup_file_events itself.
            dedup = "distinct_file_edits"
        columns = dict(TABLES[table].columns)
        sid = " | where isempty(sid) or session_id==sid" if session else ""
        project = "session_key(node_id,session_id) in (projects)"
        if "repo" in columns:
            project += " or project_key(repo) in (paths)"
        tool = "selected_tool(tool)" if "tool" in columns else "session_key(node_id,session_id) in (scoped_sessions | project session_key(node_id,session_id))"
        if "tool_hint" in columns:
            tool += " or (isempty(session_id) and selected_tool(tool_hint))"
        model = "selected_model(model)" if table in ("requests", "session_thinking") else "session_key(node_id,session_id) in (model_sessions)"
        facts.append(f"let window_{table}={table} | where in_window(ts,node_id){sid}\n"
                     f"    | where isempty(project_filter) or {project}\n"
                     f"    | invoke {dedup}(){request_neighbors if table == 'requests' else ''}\n"
                     f"    | where (isempty(tool_filter) or {tool}) and (isempty(model_filter) or {model});")
    kql = "\n".join((f"declare query_parameters({declaration});", _SCOPE.strip(), *facts, body.strip()))
    return QuerySpecV2(name, description, tuple((key, typ) for key, typ, _ in params),
                       kql, native_dynamic=native_dynamic, default_limit=limit)


_VISIBILITY = """case(block_kind == 'redacted', 'redacted',
    block_kind == 'encrypted_only', 'encrypted', block_kind == 'empty', 'empty',
    block_kind in ('visible','summary','summary_with_encrypted') or chars > 0 or isnotempty(['text']), 'visible',
    has_encrypted_content == true, 'encrypted', 'unknown')"""


_NODES = _window_view("ops.nodes_overview", "Activity, cost, latency, failures and live health by node", """
let S = scoped_sessions
    | where coalesce(last_activity_at,ended_at,started_at) >= since and coalesce(started_at,last_activity_at,ended_at) < until
    | where isempty(node_filter) or node_id == node_filter
    | summarize sessions=count(), clients=make_set_if(client_name,isnotempty(client_name),100) by node_id;
let R = window_requests;
let Q = R | summarize calls=count(), active_sessions=count_distinct(session_id), errors=countif(is_error), input_tokens=sum(input_tokens), output_tokens=sum(output_tokens),
    cache_read_tokens=sum(cache_read_tokens), cache_creation_tokens=sum(cache_creation_tokens), thinking_tokens=sum(thinking_tokens),
    nano_aiu=sum(nano_aiu), billed_usd=sum(billed_cost_usd), list_usd=sum(estimated_list_usd),
    billed_cost_calls=countif(isnotnull(billed_cost_usd)), list_cost_calls=countif(isnotnull(estimated_list_usd)),
    percentiles(ttft_ms,50,95), ttft_samples=countif(isnotnull(ttft_ms)) by node_id;
let M = R | where isnotempty(model) | summarize n=count() by node_id,model
    | order by node_id asc,n desc,model asc | summarize top_models=make_list(bag_pack('model',model,'calls',n),5) by node_id;
let T = window_tool_invocations | summarize tool_calls=count(), tool_failures=countif(is_error) by node_id;
let B = window_session_thinking | extend visibility_class=VISIBILITY
    | summarize blocks=count(), visible_blocks=countif(visibility_class=='visible'),
        encrypted_blocks=countif(has_encrypted_content or visibility_class=='encrypted'),redacted_blocks=countif(visibility_class=='redacted'),
        chars=sum(chars), encrypted_bytes=sum(encrypted_bytes) by node_id;
let A = agents_current | where not(coalesce(_deleted,false)) and in_window(coalesce(started_at,observed_at),node_id)
    | where (isempty(tool_filter) and isempty(model_filter) and isempty(project_filter)) or session_key(node_id,session_id) in (scoped_sessions | project session_key(node_id,session_id))
    | summarize agents=count() by node_id;
let H = window_hook_executions | summarize hook_runs=count(), hook_failures=countif(success==false) by node_id;
let P = window_permission_events | summarize permission_events=count(),
    denied=countif(decision startswith 'denied' or decision in~ ('deny','blocked')) by node_id;
let HB = node_heartbeats | where isempty(node_filter) or node_id==node_filter
    | where (isempty(tool_filter) and isempty(model_filter) and isempty(project_filter)) or node_id in (scoped_sessions | project node_id)
    | summarize arg_max(ts,state,aictl_version) by node_id | project node_id, heartbeat_at=ts,heartbeat_state=state,version=aictl_version;
let L = live_inflight | where isempty(node_filter) or node_id==node_filter
    | where (isempty(tool_filter) and isempty(model_filter) and isempty(project_filter)) or session_key(node_id,session_id) in (scoped_sessions | project session_key(node_id,session_id))
    | summarize arg_max(_v,_deleted,updated_at) by node_id,session_id,entity_kind,entity_id
    | where not(coalesce(_deleted,false)) and updated_at >= ago(1m*max_age_minutes)
    | summarize inflight=count() by node_id;
union S,Q,M,T,B,A,H,P,HB,L
| summarize sessions=sum(sessions), active_sessions=sum(active_sessions), clients=take_any(clients), calls=sum(calls), errors=sum(errors),
    input_tokens=sum(input_tokens), output_tokens=sum(output_tokens), cache_read_tokens=sum(cache_read_tokens),
    cache_creation_tokens=sum(cache_creation_tokens), thinking_tokens=sum(thinking_tokens), nano_aiu=sum(nano_aiu),
    billed_cost_calls=sum(billed_cost_calls), list_cost_calls=sum(list_cost_calls),
    billed_usd=sum(billed_usd), list_usd=sum(list_usd), ttft_p50_ms=max(percentile_ttft_ms_50),
    ttft_p95_ms=max(percentile_ttft_ms_95), ttft_samples=sum(ttft_samples), top_models=take_any(top_models),
    tool_calls=sum(tool_calls),tool_failures=sum(tool_failures), blocks=sum(blocks),visible_blocks=sum(visible_blocks),
    encrypted_blocks=sum(encrypted_blocks),redacted_blocks=sum(redacted_blocks),chars=sum(chars),encrypted_bytes=sum(encrypted_bytes), agents=sum(agents),
    hook_runs=sum(hook_runs),hook_failures=sum(hook_failures),permission_events=sum(permission_events),denied=sum(denied),
    heartbeat_at=max(heartbeat_at),heartbeat_state=take_any(heartbeat_state),version=take_any(version),inflight=sum(inflight) by node_id
| extend billed_usd=iff(billed_cost_calls>0,billed_usd,real(null)),list_usd=iff(list_cost_calls>0,list_usd,real(null)),
    ai_credits=nano_aiu/1e9,tokens=input_tokens+output_tokens, error_pct=iff(calls>0,100.0*errors/calls,real(null)),
    hook_failure_pct=iff(hook_runs>0,100.0*hook_failures/hook_runs,real(null)),
    denial_pct=iff(permission_events>0,100.0*denied/permission_events,real(null)),
    top_models=coalesce(top_models,dynamic([])), clients=coalesce(clients,dynamic([])),
    stale=isnull(heartbeat_at) or heartbeat_at < ago(1m*max_age_minutes), as_of=now()
| order by calls desc,node_id asc | take limit_rows
""".replace("VISIBILITY", _VISIBILITY), extra=(("max_age_minutes", "long", "30"),))


_LATENCY = _window_view("analytics.latency", "Request latency distributions and TTFT trend anomalies", """
let R = window_requests
    | project node_id,model,tool,effort,ts,ttft_ms,inter_token_latency_ms,duration_ms;
let S = materialize(R | summarize percentiles(ttft_ms,50,90,95,99), percentiles(inter_token_latency_ms,50,90,95),
    percentiles(duration_ms,50,90,95),ttft_n=countif(isnotnull(ttft_ms)),itl_n=countif(isnotnull(inter_token_latency_ms)),
    duration_n=countif(isnotnull(duration_ms)),calls=count() by model,tool,effort,node_id
    | order by calls desc,node_id asc,tool asc,model asc,effort asc | take limit_rows);
let bucket = max_of(1s,1s * ceiling((until-since)/1s / 48.0));
let Trend = R | join kind=leftsemi S on node_id,tool,model,effort | where isnotnull(ttft_ms)
    | make-series p50=percentile(ttft_ms,50) default=double(null), p95=percentile(ttft_ms,95) default=double(null),
        n=count() default=0 on ts from since to until step bucket by node_id,tool,model,effort
    | mv-apply samples=n to typeof(long) on (summarize populated=countif(samples>0))
    | extend axis_start_s=(since-datetime(1970-01-01))/1s, step_s=bucket/1s
    | project-away ts;
union (S | extend row_type='summary'),
    (Trend | where populated >= 12 | extend filled=series_fill_linear(p95)
        | extend (anomalies,score,baseline)=series_decompose_anomalies(filled)
        | project-away filled,score,baseline | extend row_type='trend'),
    (Trend | where populated < 12 | extend anomalies=dynamic(null),row_type='trend')
""")


# Match both path separators directly instead of normalizing every watcher row. A trailing
# separator alone is not a child of an internal directory; a trailing separator on a file is ignored.
_SEP = r"[/\\]"
_INTERNAL_WORKSPACE_PATH = (
    rf"path matches regex @'(?i)(?:^|{_SEP})(?:\.copilot|\.claude|\.codex|appdata{_SEP}roaming{_SEP}code|"
    rf"application support{_SEP}code|session-state|backups){_SEP}+[^/\\]|(?:^|{_SEP})logs{_SEP}process-|"
    rf"(?:^|{_SEP})(?:platform-cache|session-store)\.db{_SEP}*$|(?:-wal|-shm|-journal|\.tmp|\.lock){_SEP}*$|\.tmp\.'"
)


_REPO = _window_view("ops.repo_activity", "File changes and HEAD moves by repository and attributed session", """
let E = materialize(union
    (window_workspace_file_changes
        | where include_internal or not(INTERNAL_WORKSPACE_PATH)
        | project node_id,session_id,ts,repo,event_id=change_id,
        event_kind='file',action=change,path,renamed_from,lines_added,lines_removed,growth_bytes,git_status,tool_call_id,attribution_confidence,tool_hint),
    (window_git_head_moves | project node_id,session_id,ts,repo,event_id=move_id,event_kind='head',
        action,old_sha,new_sha,message,tool_call_id,attribution_confidence)
    | join kind=leftouter (sessions_current | where not(coalesce(_deleted,false))
        | where isempty(node_filter) or node_id==node_filter
        | project node_id,session_id,git_root,git_branch,tool,['title']) on node_id,session_id
    | extend repo=coalesce(repo,git_root), tool=coalesce(tool,tool_hint)
    | where isempty(repo_filter) or repo contains repo_filter
    | project-away node_id1,session_id1,tool_hint);
union (E | summarize file_changes=countif(event_kind=='file'),files_changed=dcountif(path,event_kind=='file'),
    head_moves=countif(event_kind=='head'),lines_added=sum(lines_added),lines_removed=sum(lines_removed),
    growth_bytes=sum(growth_bytes),last_ts=max(ts),git_root=take_any(git_root),git_branch=take_any(git_branch),
    tool=take_any(tool),['title']=take_any(['title']) by node_id,session_id,repo
    | order by last_ts desc,node_id asc,session_id asc,repo asc | take limit_rows | extend row_type='summary'),
    (E | order by ts desc,node_id asc,event_kind asc,event_id asc | take limit_rows | extend row_type='event')
""".replace("INTERNAL_WORKSPACE_PATH", _INTERNAL_WORKSPACE_PATH),
                     extra=(("repo_filter", "string", "''"), ("include_internal", "bool", "false")))


_GRAPH = _window_view("graph.lineage", "Weak lineage components, or an undirected two-hop session neighborhood", """
let vid=(k:string,n:string,s:string,i:string) { tostring(pack_array(k,n,s,i)) };
let sess=(n:string,s:string) { vid('session',n,s,'') };
let S=materialize(scoped_sessions | where isnotempty(session_id)
    | where isempty(node_filter) or node_id==node_filter
    | extend root=isnotempty(requested_session) and session_id==requested_session, last_ts=coalesce(last_activity_at,ended_at,started_at)
    | where root or (last_ts>=since and coalesce(started_at,last_ts)<until)
    | order by root desc,last_ts desc,node_id asc,session_id asc | take 4000
    | project node_id,session_id,id=sess(node_id,session_id),tool,surface,model=coalesce(final_model,initial_model),
        ['title'],credits=nano_aiu/1e9,tokens=coalesce(input_tokens,0)+coalesce(output_tokens,0),parent_session_id,resumed_from,merged_into);
let A=materialize(agents_current | where not(coalesce(_deleted,false)) and isnotempty(agent_id)
    | join kind=leftsemi S on node_id,session_id
    | order by (session_id==requested_session) desc,started_at desc,node_id asc,agent_id asc | take 6000
    | project id=vid('agent',node_id,session_id,agent_id),node_id,session_id,tool,model,['title']=coalesce(agent_display_name,agent_name),
        credits=nano_aiu/1e9,tokens=coalesce(input_tokens,0)+coalesce(output_tokens,0),spawn_depth,parent_agent_id,workflow_run_id);
let W=materialize(workflow_runs_current | where isnotempty(run_id) | join kind=leftsemi S on node_id,session_id
    | order by (session_id==requested_session) desc,started_at desc,node_id asc,run_id asc | take 4000
    | project id=vid('workflow',node_id,session_id,run_id),node_id,session_id,tool,['title']=workflow_name,credits=consumed_nano_aiu/1e9,parent_run_id);
let X=materialize(session_aliases | where isnotempty(alias_id) and (isempty(node_filter) or node_id==node_filter)
    | where session_id in (S | project session_id) and session_key(node_id,session_id) in (S | project session_key(node_id,session_id))
    | invoke dedup_aliases()
    | order by (session_id==requested_session) desc,first_seen_at desc,node_id asc,alias_id asc | take 6000
    | project id=vid('alias',node_id,alias_type,alias_id),node_id,session_id,tool,alias_type,alias_id,parent=tostring(detail.parent_session_id));
let E=materialize(union
    (S | where isnotempty(parent_session_id) | project src=sess(node_id,parent_session_id),dst=id,rel='parent_session'),
    (S | where isnotempty(resumed_from) | project src=sess(node_id,resumed_from),dst=id,rel='resumed_from'),
    (S | where isnotempty(merged_into) | project src=id,dst=sess(node_id,merged_into),rel='merged_into'),
    (A | project src=sess(node_id,session_id),dst=id,rel='session_agent'),
    (A | where isnotempty(parent_agent_id) | project src=vid('agent',node_id,session_id,parent_agent_id),dst=id,rel='parent_agent'),
    (A | where isnotempty(workflow_run_id) | project src=vid('workflow',node_id,session_id,workflow_run_id),dst=id,rel='workflow_agent'),
    (W | project src=sess(node_id,session_id),dst=id,rel='session_workflow'),
    (W | where isnotempty(parent_run_id) | project src=vid('workflow',node_id,session_id,parent_run_id),dst=id,rel='parent_run'),
    (X | project src=id,dst=sess(node_id,session_id),rel='alias_session'),
    (X | where isnotempty(parent) | project src=sess(node_id,parent),dst=sess(node_id,session_id),rel='parent_session'),
    (X | join kind=inner (S | project node_id,alias_id=session_id,other=id) on node_id,alias_id
       | where other!=sess(node_id,session_id) | project src=other,dst=sess(node_id,session_id),rel='exact_session_alias')
    | distinct src,dst,rel);
let metadata=materialize(union (S | extend node_kind='session'), (A | extend node_kind='agent'),
    (W | extend node_kind='workflow'), (X | extend node_kind='alias')
    | project id,node_kind,node_id,session_id,tool,surface,model,['title'],credits,tokens,spawn_depth,alias_type,alias_id
    | summarize take_any(*) by id);
let GV=union (metadata | project id),(datatable(id:string)['!0','!1']);
// A self-loop makes an isolated session visible to graph-match; it never becomes a returned edge.
let G=union E,(S | project src=id,dst=id,rel='!isolated'),(datatable(src:string,dst:string,rel:string)['!0','!1','!guard'])
    | make-graph src --> dst with GV on id
    | graph-mark-components kind=weak with_component_id=cc
    | graph-match (a)-[e]->(b) where e.rel != '!guard' project src=e.src,dst=e.dst,rel=e.rel,cc=tostring(a.cc);
let isroot=(id:string) {isnotempty(requested_session) and tostring(parse_json(id)[0])=='session' and tostring(parse_json(id)[2])==requested_session};
let components=G | summarize sources=make_set(src),targets=make_set(dst),rr=make_set_if(src,isroot(src)),
    rr2=make_set_if(dst,isroot(dst)),links=make_list_if(bag_pack('src',src,'dst',dst,'rel',rel),rel!='!isolated') by cc
    | extend ids=set_union(sources,targets), roots=set_union(rr,rr2), edge_count=array_length(links)
    | where isempty(requested_session) or array_length(roots)>0
    | order by edge_count desc,array_length(ids) desc,cc asc | where isnotempty(requested_session) or row_number()<=limit_rows;
let step=(rows:(cc:string,links:dynamic,frontier:dynamic)) {
    rows | mv-apply e=links on (summarize lefts=make_set_if(tostring(e.src),set_has_element(frontier,tostring(e.dst))),
        rights=make_set_if(tostring(e.dst),set_has_element(frontier,tostring(e.src))))
    | extend neighborhood=set_union(lefts,rights) | project-away lefts,rights
};
let selected=materialize(components | extend frontier=roots | invoke step() | project-rename hop1=neighborhood
    | extend frontier=hop1 | invoke step()
    | extend chosen=iff(isempty(requested_session),ids,set_union(roots,hop1,neighborhood))
    | mv-apply edge=links on (summarize chosen_links=make_list_if(edge,
        isempty(requested_session) or (set_has_element(chosen,tostring(edge.src)) and set_has_element(chosen,tostring(edge.dst)))))
    | project cc,chosen,chosen_links,roots,hop1);
union (selected | project cc,row_type='component',vertices=array_length(chosen),edges=array_length(chosen_links)),
    (selected | mv-expand id=chosen to typeof(string)
        | extend depth=case(isempty(requested_session),int(null),set_has_element(roots,id),0,set_has_element(hop1,id),1,2)
        | project cc,id,depth | join kind=leftouter metadata on id | extend parts=parse_json(id)
        | extend node_kind=coalesce(node_kind,tostring(parts[0])),node_id=coalesce(node_id,tostring(parts[1])),
            session_id=coalesce(session_id,tostring(parts[2])),row_type='vertex' | project-away parts,id1),
    (selected | mv-expand edge=chosen_links | project cc,src=tostring(edge.src),dst=tostring(edge.dst),rel=tostring(edge.rel),row_type='edge')
""", extra=(("requested_session", "string", "''"),), limit=60)


_DROP_REASONS = 'coalesce(column_ifexists("thinking_dropped_reasons", dynamic(null)), ext.thinkingDroppedReasons)'
_HAS_REASONS = """tostring(reasons) !in ('','[]','{}','null')"""


_PATTERNS = _window_view("analytics.patterns", "Fleet signals, repeating session instances, and twelve-bin occurrence counts", """
let R=window_requests;
let P=window_permission_events
    | extend denied=decision startswith 'denied' or decision in~ ('deny','blocked');
let C=window_compactions_and_rollovers | where kind startswith 'compaction'
    | extend failed=(success==false or outcome in~ ('failed','error') or isnotempty(error));
let T=materialize(window_tool_invocations
    | project node_id,session_id,ts,tool_call_id,tool_name,error_code,is_error,duration_ms
    | order by node_id asc,session_id asc,ts asc,tool_call_id asc
    | extend boundary=(node_id!=prev(node_id) or session_id!=prev(session_id) or tool_name!=prev(tool_name)
        or error_code!=prev(error_code) or not(coalesce(prev(is_error),false)) or not(coalesce(is_error,false)))
    | extend streak=row_cumsum(tolong(boundary)) | where is_error);
let Signals=materialize(union
    (R | extend reasons=DROP_REASONS
       | where thinking_dropped_blocks>0 or HAS_REASONS
       | extend reasons=case(array_length(reasons)>0,set_union(reasons,dynamic([])),gettype(reasons)=='dictionary',bag_keys(reasons),
            HAS_REASONS,pack_array(tostring(reasons)),dynamic(['unspecified']))
       | mv-expand raw_reason=reasons | extend reason=coalesce(tostring(raw_reason.reason),tostring(raw_reason.code),tostring(raw_reason))
       | project node_id,session_id,ts,family='thinking_drop',facet=strcat(reason,' / ',model,' / ',tool),
            example_id=request_key, detail=bag_pack('reason',reason,'model',model,'tool',tool,'blocks',thinking_dropped_blocks)),
    (R | extend reason=coalesce(column_ifexists("websocket_fallback_reason", ""), tostring(ext.websocketFallbackReason)),
            error_kind=coalesce(column_ifexists("websocket_fallback_error_kind", ""), tostring(ext.websocketFallbackErrorKind)),
            status_code=coalesce(column_ifexists("websocket_fallback_status_code", long(null)), tolong(ext.websocketFallbackStatusCode)),
            ms=coalesce(column_ifexists("websocket_fallback_after_ms", real(null)), todouble(ext.websocketFallbackAfterMs))
       | where isnotempty(reason) or isnotempty(error_kind) or isnotnull(ms) or isnotnull(status_code)
       | project node_id,session_id,ts,family='websocket_fallback',facet=strcat(reason,' / ',error_kind,' / ',status_code),
            example_id=request_key,ms,detail=bag_pack('reason',reason,'error_kind',error_kind,'status_code',status_code,'fallback_after_ms',ms)),
    (P | join kind=leftsemi (P | summarize qty=countif(denied) by node_id,session_id | where qty>=3) on node_id,session_id
       | project node_id,session_id,ts,family='permission_denial_burst',facet='session',hit=denied,failed=denied,
            decided=isnotempty(decision),ms=wait_ms,example_id=request_id,detail=bag_pack('decision',decision,'kind',kind)),
    (P | where request_sandbox_bypass==true
       | project node_id,session_id,ts,family='sandbox_bypass_requested',facet=kind,failed=denied,decided=isnotempty(decision),
            ms=wait_ms,example_id=request_id,detail=bag_pack('decision',decision,'reason',sandbox_bypass_reason)),
    (P | where isnotempty(assisted_approval_status)
       | project node_id,session_id,ts,family='assisted_approval',facet=assisted_approval_status,failed=denied,decided=isnotempty(decision),
            ms=wait_ms,example_id=request_id,detail=bag_pack('decision',decision,'status',assisted_approval_status)),
    (window_hook_executions
       | project node_id,session_id,ts,family='hook_hotspot',facet=hook_type,hit=coalesce(success==false,false),failed=success==false,
            decided=isnotnull(success),ms=duration_ms,example_id=hook_call_id,detail=bag_pack('exit_code',exit_code,'source',error_source)),
    (window_cache_diagnostics
       | extend total=static_prefix_bytes+dynamic_suffix_bytes
       | extend share=iff(total>0,todouble(static_prefix_bytes)/total,real(null))
       | where tostring(break_state) !in ('','[]','{}','null') or share<0.25
       | project node_id,session_id,ts,family='cache_break',facet=model,example_id=event_id,detail=bag_pack('break_state',break_state,'static_share',share)),
    (R | project node_id,session_id,agent_id,ts,request_key,cache_read_tokens,model
       | order by node_id asc,session_id asc,agent_id asc,ts asc,request_key asc
       | extend previous=prev(cache_read_tokens),same=node_id==prev(node_id) and session_id==prev(session_id) and agent_id==prev(agent_id)
       | where same and previous>20000 and cache_read_tokens<1000
       | project node_id,session_id,ts,family='cache_read_drop',facet=model,example_id=request_key,
            detail=bag_pack('before',previous,'after',cache_read_tokens,'agent_id',agent_id)),
    (T | join kind=inner (T | summarize qty=count() by streak | where qty>=2) on streak
       | project node_id,session_id,ts,family='tool_failure_streak',facet=strcat(tool_name,' / ',error_code),failed=true,decided=true,
            ms=duration_ms,example_id=tool_call_id,detail=bag_pack('tool_name',tool_name,'error_code',error_code,'qty',qty)),
    (window_fusion_runs | where isnotempty(degraded_reason) or outcome!='completed'
       | project node_id,session_id,ts,family='fusion_degraded',facet=coalesce(degraded_reason,outcome,'unspecified'),failed=true,decided=true,
            ms=duration_ms,example_id=fusion_id,detail=bag_pack('outcome',outcome,'reason',degraded_reason)),
    (window_fusion_phases | where status=='failed'
       | project node_id,session_id,ts,family='fusion_degraded',facet=strcat('phase: ',phase_kind),failed=true,decided=true,
            ms=duration_ms,example_id=phase_id,detail=bag_pack('fusion_id',fusion_id,'reason',error_reason)),
    (C | join kind=leftsemi (C | summarize qty=count(),bad=countif(failed) by node_id,session_id | where qty>=2 or bad>0) on node_id,session_id
       | project node_id,session_id,ts,family='compaction_churn',facet='session',failed,decided=isnotnull(success) or isnotempty(outcome),
            ms=duration_ms,example_id=event_id,detail=bag_pack('trigger',trigger,'outcome',outcome,'failed',failed))
    | extend hit=coalesce(hit,true),failed=coalesce(failed,false),decided=coalesce(decided,false));
let Instances=materialize(Signals | extend example_ts=iff(hit,ts,datetime(null))
    | summarize observations=count(),affected=countif(hit),failures=countif(failed),decided=countif(decided),
    p50_ms=percentile(ms,50),p95_ms=percentile(ms,95),arg_max(example_ts,example_id,detail)
    by family,facet,node_id,session_id
    | extend failure_pct=iff(decided>0,100.0*failures/decided,real(null)));
let Leaders=Instances | where affected>0
    | order by affected desc,failures desc,p95_ms desc,example_ts desc,node_id asc,session_id asc
    | summarize top_sessions=make_list(bag_pack('node_id',node_id,'session_id',session_id,'affected',affected,'failures',failures,
        'p95_ms',p95_ms,'example_ts',example_ts,'example_id',example_id,'detail',detail),5),
        repeating_sessions=countif(affected>=2),max_in_session=max(affected),sessions=count(),nodes=dcount(node_id) by family,facet;
let Spark=Signals | where hit | extend bucket=toint(12.0*((ts-since)/(until-since)))
    | make-series spark=count() default=0 on bucket from 0 to 12 step 1 by family,facet | project-away bucket;
let Fleet=Signals | summarize observations=count(),affected=countif(hit),failures=countif(failed),decided=countif(decided),
    p50_ms=percentile(ms,50),p95_ms=percentile(ms,95) by family,facet | where affected>0
    | lookup Leaders on family,facet | lookup Spark on family,facet
    | extend failure_pct=iff(decided>0,100.0*failures/decided,real(null)),row_type='fleet'
    | order by affected desc,failures desc,family asc,facet asc | take limit_rows;
union Fleet,(Instances | where affected>=2 or failures>0 | order by affected desc,failures desc,example_ts desc,node_id asc,session_id asc
    | take limit_rows | extend row_type='session')
""".replace("DROP_REASONS", _DROP_REASONS).replace("HAS_REASONS", _HAS_REASONS), limit=80)


_TRACE = _window_view("session.thinking_trace", "Policy-filtered reasoning blocks and requests whose reasoning was dropped", """
let R=materialize(window_requests
    | project node_id,session_id,request_key,api_call_id,ts,agent_id,turn_index,tool,model,provider=thinking_provider,
        thinking_tokens,thinking_dropped_blocks,reasons=DROP_REASONS,effort,ttft_ms,request_duration_ms=duration_ms);
let B=window_session_thinking;
let A=R | where isnotempty(api_call_id) | summarize arg_max(ts,request_key) by node_id,session_id,api_call_id
    | project node_id,session_id,api_call_id,api_key=request_key;
let linked=B | lookup A on node_id,session_id,api_call_id | extend request_key=coalesce(request_key,api_key);
let Blocks=linked | where ts>=since and ts<until | extend visibility_class=VISIBILITY
    | project row_type='block',node_id,session_id,request_key,api_call_id,ts,agent_id,turn_index,tool,model,provider,
        thinking_key,block_index,block_kind,chars,encrypted_bytes,has_encrypted_content,has_signature,block_title=['title'],
        duration_ms,blob_hash,visibility_class,['text']=iff(include_text and keep_text and visibility_class=='visible'
            and (ts-datetime(1970-01-01))/1s>=text_floor,['text'],'')
    | lookup (R | where isnotempty(request_key) | summarize arg_max(ts,thinking_tokens,thinking_dropped_blocks,reasons,effort,ttft_ms,request_duration_ms)
        by node_id,session_id,request_key | project-away ts) on node_id,session_id,request_key;
let Dropped=R | where ts>=since and ts<until and (thinking_dropped_blocks>0 or HAS_REASONS)
    | join kind=leftanti (linked | where isnotempty(request_key) | distinct node_id,session_id,request_key) on node_id,session_id,request_key
    | extend row_type='dropped_request',visibility_class='unknown';
let prev_row=parse_json(after_row);
let Page=materialize(union Blocks,Dropped
    | extend cursor_ts=tostring(ts),ord=coalesce(block_index,-1),item=coalesce(thinking_key,request_key,api_call_id)
    | where isempty(after_row) or case(ts!=todatetime(prev_row[0]),ts>todatetime(prev_row[0]),
        node_id!=tostring(prev_row[1]),strcmp(node_id,tostring(prev_row[1]))>0,
        ord!=tolong(prev_row[2]),ord>tolong(prev_row[2]),
        row_type!=tostring(prev_row[3]),strcmp(row_type,tostring(prev_row[3]))>0,strcmp(item,tostring(prev_row[4]))>0)
    | order by ts asc,node_id asc,ord asc,row_type asc,item asc | take limit_rows
    | extend cursor=tostring(pack_array(cursor_ts,node_id,ord,row_type,item)),
        shown=include_text and keep_text and (ts-datetime(1970-01-01))/1s>=text_floor);
let Hashes=toscalar(Page | where shown and visibility_class=='visible' and chars>4000 and isnotempty(blob_hash) | summarize make_set(blob_hash));
Page | join kind=leftouter (blob_texts(Hashes) | where isnull(size_bytes) or size_bytes==string_size(content)
    | project blob_hash,content) on blob_hash
| extend text_state=case(visibility_class=='redacted','redacted',visibility_class=='encrypted','encrypted',
    visibility_class!='visible','empty',not(shown),'withheld',isnotempty(content) and chars>4000,'reassembled',
    chars>4000 and strlen(['text'])<chars,'missing_blob',isnotempty(['text']),'inline',chars>0,'missing_blob','empty')
| extend ['text']=case(text_state=='reassembled',content,text_state in ('inline','missing_blob'),['text'],'')
| extend block_title=iff(shown,block_title,'')
| project-rename thinking_dropped_reasons=reasons
| order by ts asc,node_id asc,ord asc,row_type asc,item asc
| project-away content,blob_hash1,shown,ord,item
""".replace("DROP_REASONS", _DROP_REASONS).replace("HAS_REASONS", _HAS_REASONS).replace("VISIBILITY", _VISIBILITY),
                      limit=120, extra=(("sid", "string", ""), ("after_row", "string", "''"),
                                        ("include_text", "bool", "true"), ("keep_text", "bool", "true"),
                                        ("text_floor", "real", "0.0")))


_CACHE_PCT = ("iff(input_tokens+cache_read_tokens+cache_creation_tokens>0, "
              "round(100.0*cache_read_tokens/(input_tokens+cache_read_tokens+cache_creation_tokens),2), real(null))")

_KPIS = _window_view("overview.kpis", "Requests, tools and active sessions in the exact window", """
let S = scoped_sessions
    | where coalesce(last_activity_at,ended_at,started_at)>=since and coalesce(started_at,last_activity_at,ended_at)<until
    | summarize sessions=count();
let R = window_requests | summarize active_sessions=count_distinct(session_key(node_id,session_id)), nodes=dcount(node_id),
    requests=count(), request_errors=countif(is_error), input_tokens=sum(input_tokens), output_tokens=sum(output_tokens),
    cache_read_tokens=sum(cache_read_tokens), cache_creation_tokens=sum(cache_creation_tokens), thinking_tokens=sum(thinking_tokens),
    nano_aiu=sum(nano_aiu), estimated_list_usd=sum(estimated_list_usd), billed_cost_usd=sum(billed_cost_usd),
    billed_cost_calls=countif(isnotnull(billed_cost_usd)), list_cost_calls=countif(isnotnull(estimated_list_usd)),
    duration_ms_sum=sum(duration_ms);
let T = window_tool_invocations | summarize tool_calls=count(), tool_errors=countif(is_error),
    test_runs=countif(is_test_run), test_failures=countif(is_test_run and is_error), edits=countif(is_edit),
    permission_denials=countif(confirm=='denied');
union S, R, T
| summarize sessions=sum(sessions), active_sessions=sum(active_sessions), nodes=sum(nodes),
    requests=sum(requests), request_errors=sum(request_errors), input_tokens=sum(input_tokens), output_tokens=sum(output_tokens),
    cache_read_tokens=sum(cache_read_tokens), cache_creation_tokens=sum(cache_creation_tokens), thinking_tokens=sum(thinking_tokens),
    nano_aiu=sum(nano_aiu), estimated_list_usd=sum(estimated_list_usd), billed_cost_usd=sum(billed_cost_usd),
    billed_cost_calls=sum(billed_cost_calls), list_cost_calls=sum(list_cost_calls), duration_ms_sum=sum(duration_ms_sum),
    tool_calls=sum(tool_calls), tool_errors=sum(tool_errors), test_runs=sum(test_runs), test_failures=sum(test_failures),
    edits=sum(edits), permission_denials=sum(permission_denials)
| extend ai_credits=nano_aiu/1e9, billed_cost_usd=iff(billed_cost_calls>0,billed_cost_usd,real(null)),
    estimated_list_usd=iff(list_cost_calls>0,estimated_list_usd,real(null)), cache_hit_pct=CACHE_PCT,
    request_error_pct=iff(requests>0,round(100.0*request_errors/requests,2),real(null))
| extend billed_usd=billed_cost_usd,list_usd=estimated_list_usd
""".replace("CACHE_PCT", _CACHE_PCT))

_MODELS = _window_view("overview.model_efficiency", "Request costs, cache use and errors by repository, client and model", """
window_requests | lookup kind=leftouter (scoped_sessions | project node_id,session_id,repository,surface) on node_id,session_id
| summarize sessions=count_distinct(session_key(node_id,session_id)), calls=count(), errors=countif(is_error),
    input_tokens=sum(input_tokens),output_tokens=sum(output_tokens),cache_read_tokens=sum(cache_read_tokens),
    cache_creation_tokens=sum(cache_creation_tokens),thinking_tokens=sum(thinking_tokens),nano_aiu=sum(nano_aiu),
    estimated_list_usd=sum(estimated_list_usd),billed_cost_usd=sum(billed_cost_usd),
    billed_cost_calls=countif(isnotnull(billed_cost_usd)),list_cost_calls=countif(isnotnull(estimated_list_usd)),
    avg_duration_ms=round(avg(duration_ms),1) by repository,tool,surface,model,effort
| extend ai_credits=nano_aiu/1e9, error_pct=round(100.0*errors/calls,2), cache_hit_pct=CACHE_PCT,
    estimated_list_usd=iff(list_cost_calls>0,estimated_list_usd,real(null)), billed_cost_usd=iff(billed_cost_calls>0,billed_cost_usd,real(null)),
    thinking_share_pct=iff(output_tokens>0,round(100.0*thinking_tokens/output_tokens,1),real(null))
| extend billed_usd=billed_cost_usd,list_usd=estimated_list_usd
| order by calls desc,repository asc,tool asc,surface asc,model asc,effort asc | take limit_rows
""".replace("CACHE_PCT", _CACHE_PCT))

_TOOLS = _window_view("overview.tool_health", "Tool volume, errors, tests, edits and confirmation waits", """
window_tool_invocations | summarize sessions=count_distinct(session_key(node_id,session_id)),calls=count(),errors=countif(is_error),
    tests=countif(is_test_run),test_failures=countif(is_test_run and is_error),edits=countif(is_edit),
    denied=countif(confirm=='denied'),blocked=countif(confirm=='blocked'),avg_duration_ms=round(avg(duration_ms),1),
    confirm_wait_ms_sum=round(sum(confirm_wait_ms),1),input_bytes=sum(input_bytes),output_bytes=sum(output_bytes)
    by tool,tool_name,category,mcp_server
| extend error_pct=round(100.0*errors/calls,2)
| order by calls desc,tool asc,tool_name asc,category asc,mcp_server asc | take limit_rows
""")

_SKILLS = _window_view("skills.daily", "Skill use by client, skill and trigger", """
window_skill_uses | invoke resolve_skill_names(skill_names())
| summarize uses=count(), ref_uses=countif(event_kind=='invoked_ref') by tool,name,trigger,source,plugin_name
| order by uses desc,tool asc,name asc,trigger asc,source asc,plugin_name asc | take limit_rows
""")

_FUSION = _window_view("fusion.daily", "Fused-reply outcomes and credit cost", """
window_fusion_runs | summarize runs=count(),degraded=countif(isnotempty(degraded_reason)),requests=sum(request_count),
    ai_credits=sum(nano_aiu)/1e9,avg_duration_ms=round(avg(duration_ms),1) by synthetic_model,pattern,primary_model,final_source_model,outcome
| order by runs desc,synthetic_model asc,pattern asc,primary_model asc,final_source_model asc,outcome asc | take limit_rows
""")

_HOOKS = _window_view("hooks.daily", "Hook execution counts, failures and latency", """
window_hook_executions | summarize runs=count(),failures=countif(success==false),avg_duration_ms=round(avg(duration_ms),1) by tool,hook_type,source
| extend failure_pct=round(100.0*failures/runs,2) | order by runs desc,tool asc,hook_type asc,source asc | take limit_rows
""")


def _session_examples(keys: str, n: int, *, errors: str = "", credits: bool = False) -> str:
    """Reduce per node-qualified session before ranking; ties have a stable drill-down order."""
    aggregate = ", errors=countif(" + errors + ")" if errors else ""
    fields = ", 'errors',errors" if errors else ""
    if credits:
        aggregate += ", credits=iff(countif(isnotnull(nano_aiu))>0,sum(nano_aiu)/1e9,real(null))"
        fields += ", 'credits',credits"
    return f"""
    | summarize calls=count(){aggregate} by {keys},node_id,session_id
    | extend attributed=isnotempty(session_id) and isnotempty(node_id)
    | order by calls desc,node_id asc,session_id asc
    | summarize sessions=countif(attributed),top_sessions=make_list_if(
        bag_pack('node_id',node_id,'session_id',session_id,'calls',calls{fields}),attributed,{n}) by {keys}"""


# Kusto union tables are rectangular; the HTTP discriminated unions expose only each variant's columns.
_GAP_METRICS = "requests sessions same_model_pct cache_hit_pct avg_cache_creation avg_cache_read avg_input list_usd top_sessions"
INSIGHT_ROW_FIELDS = {
    "analytics.cache_expiry": {
        "by_gap": ("ttl_group gap_bucket bucket_order " + _GAP_METRICS).split(),
        "by_ratio": ("ttl_group ttl_ratio_bucket ratio_order " + _GAP_METRICS).split(),
    },
    "analytics.compaction": {
        "summary": ("kind tool events sessions avg_before_tokens avg_after_tokens avg_drop_pct p50_before_tokens "
                    "p90_before_tokens total_dropped_tokens top_sessions").split(),
        "event": ("node_id session_id ts kind trigger tool before_tokens after_tokens dropped_tokens dropped_messages "
                  "preserved_messages title repository").split(),
        "prefix_split": ("kind tool events sessions p50_prefix_bytes p50_suffix_bytes "
                         "p50_cumulative_credits top_sessions").split(),
    },
    "analytics.tool_quadrant": {
        "tool": ("tool_name category mcp_server calls sessions errors error_pct p50_duration_ms p95_duration_ms "
                 "p50_output_bytes p95_output_bytes total_output_bytes tests test_failures edits denied "
                 "confirm_wait_p50_ms confirm_wait_total_ms top_sessions").split(),
        "hook": "hook_type tool runs failures failure_pct p50_ms p95_ms total_ms sessions top_sessions".split(),
        "permission": "decision tool_name events sessions sandbox_bypasses assisted p50_wait_ms total_wait_ms top_sessions".split(),
    },
    "analytics.orchestration": {
        "delegation": ("bucket bucket_order sessions p50_credits p90_credits p50_calls p50_tools "
                       "child_credit_share_pct top_sessions").split(),
        "fusion_run": ("node_id session_id title fusion_id phases outcome primary_model final_model total_duration_ms "
                       "nano_aiu ai_credits ts").split(),
        "autopilot": "node_id session_id title objective_id status updated_at".split(),
    },
    "analytics.process": {
        "summary": ("sessions sessions_with_todos sessions_open_todos sessions_blocked_todos sessions_active_todos "
                    "sessions_with_plan sessions_task_complete sessions_with_checkpoints sessions_with_objectives "
                    "todos_total todos_done todos_in_progress todos_blocked todos_pending deps_total completion_pct").split(),
        "by_project": ("repository sessions sessions_with_todos sessions_open_todos sessions_blocked_todos "
                       "sessions_with_plan sessions_task_complete todos_total todos_done todos_in_progress "
                       "todos_blocked todos_pending completion_pct top_sessions").split(),
        "session": ("node_id session_id tool title repository started_at last_activity_at todos_total todos_done "
                    "todos_in_progress todos_blocked todos_pending deps_count current_todo blocked_todo "
                    "has_plan task_complete checkpoints objectives").split(),
    },
}


def _insight_union(view: str, **variants: str) -> str:
    def branch(tag: str, expr: str) -> str:
        columns = ",".join(f"['{col}']" for col in INSIGHT_ROW_FIELDS[view][tag])
        return f"({expr} | project row_type='{tag}',{columns})"
    return "\nunion " + ",\n".join(branch(tag, expr) for tag, expr in variants.items())


_RHYTHM = _window_view("analytics.rhythm", "Observed request activity by weekday and hour at a fixed UTC offset", f"""
let R=materialize(window_requests | extend local_ts=ts+1m*tz_offset_minutes
    | project dow=toint(dayofweek(local_ts)/1d),hour=datetime_part('hour',local_ts),node_id,session_id,model,
        is_error,nano_aiu,estimated_list_usd,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,ttft_ms);
let S=R {_session_examples("dow,hour", 3, credits=True)};
let M=R | where isnotempty(model) | summarize n=count() by dow,hour,model | order by n desc,model asc
    | summarize models=make_list(model,1) by dow,hour | project dow,hour,top_model=tostring(models[0]);
R | summarize calls=count(),errors=countif(is_error),nano_aiu=iff(countif(isnotnull(nano_aiu))>0,sum(nano_aiu),long(null)),
    list_usd=iff(countif(isnotnull(estimated_list_usd))>0,sum(estimated_list_usd),real(null)),
    input_tokens=sum(input_tokens),output_tokens=sum(output_tokens),cache_read_tokens=sum(cache_read_tokens),
    cache_creation_tokens=sum(cache_creation_tokens),ttft_p50_ms=percentile(ttft_ms,50) by dow,hour
| lookup S on dow,hour | lookup M on dow,hour
| project dow,hour,calls,sessions,errors,error_pct=100.0*errors/calls,ai_credits=nano_aiu/1e9,nano_aiu,list_usd,
    input_tokens,output_tokens,cache_hit_pct={_CACHE_PCT},ttft_p50_ms,top_model,top_sessions
| order by dow asc,hour asc | take limit_rows
""", limit=168, extra=(("tz_offset_minutes", "long", "0"),))


_FRONTIER = _window_view("analytics.frontier", "Request latency, cache, reasoning and cost by model, effort and client", f"""
let R=materialize(window_requests | extend reasons={_DROP_REASONS}
    | project node_id,session_id,model,effort,tool,is_error,ttft_ms,inter_token_latency_ms,duration_ms,input_tokens,
        output_tokens,cache_read_tokens,cache_creation_tokens,thinking_tokens,nano_aiu,estimated_list_usd,
        dropped=thinking_dropped_blocks>0 or {_HAS_REASONS},
        fallback=isnotempty(coalesce(websocket_fallback_reason,tostring(ext.websocketFallbackReason))) or
            isnotempty(coalesce(websocket_fallback_error_kind,tostring(ext.websocketFallbackErrorKind))) or
            isnotnull(coalesce(websocket_fallback_after_ms,toreal(ext.websocketFallbackAfterMs))) or
            isnotnull(coalesce(websocket_fallback_status_code,tolong(ext.websocketFallbackStatusCode))));
let S=R {_session_examples("model,effort,tool", 4, credits=True)};
R | summarize calls=count(),errors=countif(is_error),ttft_p50_ms=percentile(ttft_ms,50),ttft_p90_ms=percentile(ttft_ms,90),
    ttft_p95_ms=percentile(ttft_ms,95),ttft_n=countif(isnotnull(ttft_ms)),itl_p50_ms=percentile(inter_token_latency_ms,50),
    itl_p95_ms=percentile(inter_token_latency_ms,95),itl_n=countif(isnotnull(inter_token_latency_ms)),
    duration_p50_ms=percentile(duration_ms,50),duration_p95_ms=percentile(duration_ms,95),duration_n=countif(isnotnull(duration_ms)),
    input_tokens=sum(input_tokens),output_tokens=sum(output_tokens),cache_read_tokens=sum(cache_read_tokens),
    cache_creation_tokens=sum(cache_creation_tokens),thinking_tokens=iff(countif(isnotnull(thinking_tokens))>0,sum(thinking_tokens),long(null)),
    nano_aiu=iff(countif(isnotnull(nano_aiu))>0,sum(nano_aiu),long(null)),
    list_usd=iff(countif(isnotnull(estimated_list_usd))>0,sum(estimated_list_usd),real(null)),
    thinking_dropped_calls=countif(dropped),ws_fallbacks=countif(fallback) by model,effort,tool
| order by calls desc,model asc,effort asc,tool asc | take limit_rows
| lookup S on model,effort,tool
| extend ai_credits=nano_aiu/1e9,error_pct=100.0*errors/calls,cache_hit_pct={_CACHE_PCT},
    thinking_share_pct=iff(output_tokens>0,100.0*thinking_tokens/output_tokens,real(null)),
    usd_per_1k_out=iff(output_tokens>0 and isnotnull(list_usd),round(1000.0*list_usd/output_tokens,4),real(null))
| order by calls desc,model asc,effort asc,tool asc
""", limit=120)


# Select the *current* request's model/tool after prev(): a model switch must not invent a longer idle gap.
_REQUEST_NEIGHBORS = """
    | project node_id,session_id,agent_id,request_key,ts,model,tool,cache_ttl_seconds,nano_aiu,estimated_list_usd,
        cache_creation_tokens,cache_read_tokens,input_tokens
    | order by node_id asc,session_id asc,agent_id asc,ts asc,request_key asc
    | serialize prev_ttl=prev(cache_ttl_seconds),prev_model=prev(model),gap_s=(ts-prev(ts))/1s,
        same_stream=node_id==prev(node_id) and session_id==prev(session_id) and agent_id==prev(agent_id)
    | where same_stream and gap_s>0 and gap_s<=14400"""

_CACHE_EXPIRY = _window_view("analytics.cache_expiry", "Observed cache reads after idle gaps, by prior request TTL", f"""
let P=materialize(window_requests
    | extend ttl_group=case(prev_ttl==300,'5m',prev_ttl==1800,'30m',prev_ttl>0,strcat(tostring(prev_ttl/60.0),'m'),'unknown'),
        ratio=iff(prev_ttl>0,gap_s/prev_ttl,real(null)),
        bucket_order=case(gap_s<30,0,gap_s<120,1,gap_s<300,2,gap_s<900,3,gap_s<1800,4,gap_s<3600,5,6)
    | extend ratio_order=case(isnull(ratio),int(null),ratio<0.25,0,ratio<0.5,1,ratio<0.85,2,ratio<1,3,ratio<1.5,4,ratio<=3,5,6)
    | project node_id,session_id,ttl_group,bucket_order,ratio_order,same_model=iff(isnotempty(model) and isnotempty(prev_model),
        todouble(model==prev_model),real(null)),cache_creation_tokens,cache_read_tokens,input_tokens,nano_aiu,estimated_list_usd);
let B=materialize(union (P | project-away ratio_order | extend row_type='by_gap' | project-rename ord=bucket_order),
    (P | where isnotnull(ratio_order) | project-away bucket_order | extend row_type='by_ratio' | project-rename ord=ratio_order));
let S=B {_session_examples("row_type,ttl_group,ord", 3, credits=True)};
let Curves=materialize(B | summarize requests=count(),same_model_pct=100.0*avg(same_model),
    avg_cache_creation=avg(cache_creation_tokens),avg_cache_read=avg(cache_read_tokens),avg_input=avg(input_tokens),
    cache_read_tokens=sum(cache_read_tokens),cache_creation_tokens=sum(cache_creation_tokens),input_tokens=sum(input_tokens),
    list_usd=iff(countif(isnotnull(estimated_list_usd))>0,sum(estimated_list_usd),real(null)) by row_type,ttl_group,ord
    | lookup S on row_type,ttl_group,ord | extend cache_hit_pct={_CACHE_PCT});
""" + _insight_union("analytics.cache_expiry",
    by_gap="""Curves | where row_type=='by_gap' | extend bucket_order=ord,
        gap_bucket=tostring(dynamic(['<30s','30s-2m','2m-5m','5m-15m','15m-30m','30m-60m','1h-4h'])[ord])
        | order by ttl_group asc,ord asc | take limit_rows""",
    by_ratio="""Curves | where row_type=='by_ratio' | extend ratio_order=ord,
        ttl_ratio_bucket=tostring(dynamic(['<0.25x','0.25-0.5x','0.5-0.85x','0.85-1.0x','1.0-1.5x','1.5-3.0x','>3.0x'])[ord])
        | order by ttl_group asc,ord asc | take limit_rows"""), request_neighbors=_REQUEST_NEIGHBORS)


_COMPACTION = _window_view("analytics.compaction", "Context reduction events and reported prompt-prefix/checkpoint measurements", f"""
let C=materialize(window_compactions_and_rollovers | project node_id,session_id,event_id,ts,['kind'],trigger,tool,before_tokens,
    after_tokens,dropped_tokens=coalesce(tokens_removed,before_tokens-after_tokens),
    dropped_messages=coalesce(messages_removed,iff(['kind'] in ('truncation','context_cleared'),before_messages-after_messages,long(null))),
    preserved_messages=coalesce(before_messages-messages_removed,iff(['kind'] in ('truncation','context_cleared'),after_messages,long(null))));
let D=materialize(window_cache_diagnostics | where ['kind'] in ('system_prompt_split','usage_checkpoint')
    | project node_id,session_id,['kind'],tool,static_prefix_bytes,dynamic_suffix_bytes,cumulative_nano_aiu);
let CS=C {_session_examples("['kind'],tool", 3)};
let DS=D {_session_examples("['kind'],tool", 3)};
let Summary=C | summarize events=count(),avg_before_tokens=avg(before_tokens),avg_after_tokens=avg(after_tokens),
    avg_drop_pct=avg(iff(before_tokens>0,100.0*(before_tokens-after_tokens)/before_tokens,real(null))),
    p50_before_tokens=percentile(before_tokens,50),p90_before_tokens=percentile(before_tokens,90),
    total_dropped_tokens=iff(countif(isnotnull(dropped_tokens))>0,sum(dropped_tokens),long(null)) by ['kind'],tool
    | lookup CS on ['kind'],tool;
let Events=C | order by ts desc,node_id asc,session_id asc,event_id asc | take limit_rows
    | lookup (scoped_sessions | project node_id,session_id,['title'],repository) on node_id,session_id
    | order by ts desc,node_id asc,session_id asc,event_id asc;
let Prefix=D | summarize events=count(),p50_prefix_bytes=percentile(static_prefix_bytes,50),
    p50_suffix_bytes=percentile(dynamic_suffix_bytes,50),p50_cumulative_credits=percentile(cumulative_nano_aiu,50)/1e9
    by ['kind'],tool | lookup DS on ['kind'],tool;
""" + _insight_union("analytics.compaction", summary="Summary", event="Events", prefix_split="Prefix"), limit=60)


_TOOL_QUADRANT = _window_view("analytics.tool_quadrant", "Tool payloads and failures, hook latency and permission waits", f"""
let T=materialize(window_tool_invocations | project node_id,session_id,tool_call_id,tool_name,category,mcp_server,
    duration_ms,output_bytes,is_error,is_test_run,is_edit,confirm,confirm_wait_ms);
let H=materialize(window_hook_executions | project node_id,session_id,hook_type,tool,success,duration_ms);
let P=materialize(window_permission_events | project node_id,session_id,tool_call_id,decision,wait_ms,
        request_sandbox_bypass,assisted_approval_status
    | join kind=leftouter (T | where isnotempty(tool_call_id) | project node_id,session_id,tool_call_id,tool_name)
        on node_id,session_id,tool_call_id | project-away node_id1,session_id1,tool_call_id1);
let TS=T {_session_examples("tool_name,category,mcp_server", 3, errors="is_error")};
let HS=H {_session_examples("hook_type,tool", 3, errors="success==false")};
let PS=P {_session_examples("decision,tool_name", 3)};
let Tools=T | summarize calls=count(),errors=countif(is_error),p50_duration_ms=percentile(duration_ms,50),
    p95_duration_ms=percentile(duration_ms,95),p50_output_bytes=percentile(output_bytes,50),
    p95_output_bytes=percentile(output_bytes,95),total_output_bytes=iff(countif(isnotnull(output_bytes))>0,sum(output_bytes),long(null)),
    tests=countif(is_test_run),test_failures=countif(is_test_run and is_error),edits=countif(is_edit),
    denied=countif(confirm startswith 'denied' or confirm in~ ('deny','blocked')),confirm_wait_p50_ms=percentile(confirm_wait_ms,50),
    confirm_wait_total_ms=iff(countif(isnotnull(confirm_wait_ms))>0,sum(confirm_wait_ms),real(null)) by tool_name,category,mcp_server
    | extend error_pct=100.0*errors/calls | order by calls desc,tool_name asc,category asc,mcp_server asc
    | take min_of(80,limit_rows) | lookup TS on tool_name,category,mcp_server | order by calls desc,tool_name asc,category asc,mcp_server asc;
let Hooks=H | summarize runs=count(),failures=countif(success==false),p50_ms=percentile(duration_ms,50),
    p95_ms=percentile(duration_ms,95),total_ms=iff(countif(isnotnull(duration_ms))>0,sum(duration_ms),real(null)) by hook_type,tool
    | extend failure_pct=100.0*failures/runs | order by total_ms desc,hook_type asc,tool asc
    | take min_of(40,limit_rows) | lookup HS on hook_type,tool | order by total_ms desc,hook_type asc,tool asc;
let Permissions=P | summarize events=count(),sandbox_bypasses=countif(request_sandbox_bypass),
    assisted=countif(isnotempty(assisted_approval_status)),p50_wait_ms=percentile(wait_ms,50),
    total_wait_ms=iff(countif(isnotnull(wait_ms))>0,sum(wait_ms),real(null)) by decision,tool_name
    | order by events desc,decision asc,tool_name asc | take min_of(40,limit_rows)
    | lookup PS on decision,tool_name | order by events desc,decision asc,tool_name asc;
""" + _insight_union("analytics.tool_quadrant", tool="Tools", hook="Hooks", permission="Permissions"), limit=80)


_ORCHESTRATION = _window_view("analytics.orchestration", "Delegation fan-out, request credits, fusion phases and objective updates", """
let S=materialize(scoped_sessions | project node_id,session_id,['title']);
let A=agents_current | where not(coalesce(_deleted,false)) and isnotempty(agent_id)
    | where isempty(node_filter) or node_id==node_filter
    | where coalesce(started_at,observed_at,ended_at)<until and coalesce(ended_at,observed_at,started_at)>=since
    | join kind=leftsemi S on node_id,session_id | summarize subagents=count() by node_id,session_id;
let R=window_requests | summarize calls=count(),known=countif(isnotnull(nano_aiu)),nano=sum(nano_aiu),
    child_nano=sumif(nano_aiu,isnotempty(agent_id)) by node_id,session_id;
let T=window_tool_invocations | summarize tool_calls=count() by node_id,session_id;
let Cohort=union A,R,T | summarize calls=sum(calls),known=sum(known),nano=sum(nano),child_nano=sum(child_nano),
    tool_calls=sum(tool_calls),subagents=sum(subagents) by node_id,session_id | lookup S on node_id,session_id
    | extend credits=iff(calls==0 or known>0,nano/1e9,real(null)),
        bucket_order=case(subagents==0,0,subagents<=2,1,subagents<=5,2,subagents<=15,3,4);
let Delegation=Cohort | order by credits desc,calls desc,node_id asc,session_id asc
    | summarize sessions=count(),p50_credits=percentile(credits,50),p90_credits=percentile(credits,90),
        p50_calls=percentile(calls,50),p50_tools=percentile(tool_calls,50),nano=sum(nano),child_nano=sum(child_nano),
        top_sessions=make_list(bag_pack('node_id',node_id,'session_id',session_id,'title',['title'],
            'subagents',subagents,'credits',credits,'calls',calls),4) by bucket_order
    | extend bucket=tostring(dynamic(['0 (solo)','1-2','3-5','6-15','16+'])[bucket_order]),
        child_credit_share_pct=iff(nano>0,100.0*child_nano/nano,real(null)) | order by bucket_order asc;
let Runs=materialize(window_fusion_runs | project node_id,session_id,fusion_id,outcome,primary_model,
    final_model=final_source_model,total_duration_ms=duration_ms,nano_aiu,ai_credits=nano_aiu/1e9,ts
    | order by ts desc,node_id asc,session_id asc,fusion_id asc | take min_of(40,limit_rows));
let Phases=window_fusion_phases | join kind=leftsemi Runs on node_id,session_id,fusion_id
    | order by ts asc,phase_id asc | summarize phases=make_list(bag_pack('phase_kind',phase_kind,'model',model,
        'duration_ms',duration_ms,'status',status)) by node_id,session_id,fusion_id;
let Fusion=Runs | lookup Phases on node_id,session_id,fusion_id | lookup S on node_id,session_id
    | extend phases=coalesce(phases,dynamic([])) | order by ts desc,node_id asc,session_id asc,fusion_id asc;
let Objectives=autopilot_objectives_current | where in_window(updated_at,node_id)
    | lookup kind=inner S on node_id,session_id | order by updated_at desc,node_id asc,session_id asc,objective_id asc
    | take limit_rows;
""" + _insight_union("analytics.orchestration", delegation="Delegation", fusion_run="Fusion", autopilot="Objectives"), limit=40)


_DELIVERY = _window_view("analytics.delivery", "Repository request credits, logical edits, observed workspace churn and distinct commits", f"""
let S=materialize(scoped_sessions | project node_id,session_id,['title'],session_tool=tool,
    session_repo=project_key(coalesce(git_root,project_path)),started_at,ended_at,last_activity_at);
let R=materialize(window_requests | summarize calls=count(),nano=sum(nano_aiu),known=countif(isnotnull(nano_aiu)),list_cost_calls=countif(isnotnull(estimated_list_usd)),
    usd=sum(estimated_list_usd),it=sum(input_tokens),cr=sum(cache_read_tokens),cw=sum(cache_creation_tokens),last_ts=max(ts)
    by node_id,session_id,model);
let C=materialize(window_session_commits | where isnotempty(sha) | project node_id,session_id,sha,ts);
let Commits=C | lookup S on node_id,session_id | where isnotempty(session_repo)
    | summarize commits=count_distinct(sha) by repository=session_repo;
let Models=R | where isnotempty(model) | lookup S on node_id,session_id | where isnotempty(session_repo)
    | summarize n=sum(calls) by repository=session_repo,model | order by n desc,model asc
    | summarize top_models=make_list(model,3) by repository;
let PerSession=union
    (S | where coalesce(last_activity_at,ended_at,started_at)>=since and coalesce(started_at,last_activity_at,ended_at)<until
        | project node_id,session_id,last_ts=max_of(iff(in_window(started_at,node_id),started_at,datetime(null)),
            iff(in_window(ended_at,node_id),ended_at,datetime(null)),iff(in_window(last_activity_at,node_id),last_activity_at,datetime(null)))),
    (R | project-away model),
    (window_tool_invocations | summarize tool_calls=count(),tool_errors=countif(is_error),test_runs=countif(is_test_run),
        test_failures=countif(is_test_run and is_error),last_ts=max(ts) by node_id,session_id),
    (window_file_events
        | where action !in~ ('read','rewind_snapshot','editing_snapshot') and actor!='outside_session'
        | summarize edits=count(),last_ts=max(ts) by node_id,session_id),
    (C | summarize session_commits=count(),last_ts=max(ts) by node_id,session_id),
    (window_workspace_file_changes | where not({_INTERNAL_WORKSPACE_PATH})
        | summarize added=sum(lines_added),removed=sum(lines_removed),an=countif(isnotnull(lines_added)),
            rn=countif(isnotnull(lines_removed)),last_ts=max(ts) by node_id,session_id,repo | extend observed_repo=project_key(repo)),
    (window_git_head_moves | summarize head_moves=count(),last_ts=max(ts) by node_id,session_id,repo | extend observed_repo=project_key(repo))
    | lookup S on node_id,session_id | extend repository=coalesce(session_repo,observed_repo) | where isnotempty(repository)
    | summarize calls=sum(calls),nano=sum(nano),known=sum(known),usd=sum(usd),list_cost_calls=sum(list_cost_calls),it=sum(it),cr=sum(cr),cw=sum(cw),
        tool_calls=sum(tool_calls),tool_errors=sum(tool_errors),edits=sum(edits),test_runs=sum(test_runs),test_failures=sum(test_failures),
        added=sum(added),removed=sum(removed),an=sum(an),rn=sum(rn),session_commits=sum(session_commits),head_moves=sum(head_moves),
        last_ts=max(last_ts),['title']=take_any(['title']),tool=take_any(session_tool) by repository,node_id,session_id
    | extend credits=iff(calls==0 or known>0,nano/1e9,real(null));
PerSession | order by credits desc,session_commits desc,node_id asc,session_id asc
| summarize sessions=countif(isnotempty(session_id)),active_sessions=countif(calls>0 and isnotempty(session_id)),
    calls=sum(calls),nano_aiu=iff(sum(calls)==0 or sum(known)>0,sum(nano),long(null)),
    list_usd=iff(sum(list_cost_calls)>0,sum(usd),real(null)),input_tokens=sum(it),
    cache_read_tokens=sum(cr),cache_creation_tokens=sum(cw),tool_calls=sum(tool_calls),tool_errors=sum(tool_errors),edits=sum(edits),
    lines_added=iff(sum(an)>0,sum(added),long(null)),lines_removed=iff(sum(rn)>0,sum(removed),long(null)),
    test_runs=sum(test_runs),test_failures=sum(test_failures),head_moves=sum(head_moves),last_ts=max(last_ts),
    tools=make_set_if(tool,isnotempty(tool)),top_sessions=make_list_if(bag_pack('node_id',node_id,'session_id',session_id,
        'title',['title'],'credits',credits,'commits',session_commits),isnotempty(session_id),4) by repository
| lookup Commits on repository | lookup Models on repository
| extend ai_credits=nano_aiu/1e9,cache_hit_pct={_CACHE_PCT},commits=coalesce(commits,long(0)),top_models=coalesce(top_models,dynamic([])),
    tool_error_pct=iff(tool_calls>0,100.0*tool_errors/tool_calls,real(null)),
    test_pass_pct=iff(test_runs>0,100.0*(test_runs-test_failures)/test_runs,real(null))
| extend credits_per_commit=iff(commits>0,ai_credits/commits,real(null))
| project-away input_tokens,cache_read_tokens,cache_creation_tokens,tool_errors
| order by ai_credits desc,repository asc | take limit_rows
""", limit=40, logical_edits=True)


_GOV_SCOPE = """
let selected_node=(n:string){isempty(node_filter) or n==node_filter};
let selected_tool=(t:string){isempty(tool_filter) or t in (split(tool_filter,','))};
let selected_paths=toscalar(print p=iff(gettype(parse_json(project_filter))=='array',
    parse_json(project_filter),split(project_filter,',')) | mv-expand p to typeof(string)
    | where isnotempty(p) | summarize make_set(project_key(p)));
let chosen=(p:string){set_has_element(selected_paths,project_key(p))};
let below=(p:string,root:string){isnotempty(root) and (p==root or p startswith_cs strcat(trim_end('/+',root),'/'))};
"""

_GOV_CONFIG = """
let configs=tool_config_snapshots
    | where scope=='effective' and ts<until and selected_node(node_id) and selected_tool(tool)
    | summarize arg_max(ts,entries,project_path) by node_id,tool,root=project_key(project_path);
"""

# Keep ownership evidence even when a tool filter is set: a repository recorded by one
# client also identifies untagged project files discovered by another client on that node.
_GOV_INVENTORY = r"""
let roots=sessions_current | where selected_node(node_id) and not(coalesce(_deleted,false))
    | extend activity=coalesce(last_activity_at,ended_at,started_at),root=coalesce(git_root,project_path)
    | where isnotempty(root) and coalesce(started_at,activity)<until
    | where isempty(project_filter) or chosen(root) or chosen(project_path)
        or below(project_key(root),tostring(selected_paths[0])) or array_length(selected_paths)>1
    | summarize active_sessions=countif(selected_tool(tool) and activity>=until-30d and activity<until),
        window_sessions=countif(selected_tool(tool) and activity>=since and activity<until),
        repositories=make_set_if(repository,isnotempty(repository) and selected_tool(tool)),
        git=countif(isnotempty(git_root))>0 by node_id,project_path=root,tool
    | project node_id,project_path,tool,active_sessions,window_sessions,repositories,git,row_type='root';
let later=workspace_files_current | where selected_node(node_id) and _v>=until | project node_id,path;
let files=union (workspace_files_current | where selected_node(node_id) and _v<until),
    (workspace_files | where selected_node(node_id) and _v<until and path in (later | project path)
        | join kind=leftsemi later on node_id,path | summarize arg_max(_v,*) by node_id,path)
    | where selected_tool(tool) and not(coalesce(_deleted,false))
    | where category in~ ('prompt','prompts','instruction','instructions','rule','rules','skill','skills','agent',
        'agents','custom_agent','memory','memories','command','commands','hook','hooks','config','config_files','ignore','hidden')
        or category startswith 'hidden ('
    | where scope !in~ ('session','runtime')
    | extend p=project_key(path), folder=coalesce(project_key(extract(@'^(.*)[/\\][^/\\]+$',1,path)),iff(path startswith_cs '/','/','')),
        inherited=scope in~ ('global','system','managed','policy','user','profile')
    | project node_id,tool,project_path,path,category,scope,size_bytes,tokens,lines,mtime,meta,p,folder,inherited;
let inventory=union (files | where isempty(project_filter)),
    (files | where isnotempty(project_filter) | mv-expand target=selected_paths to typeof(string)
        | where inherited or chosen(project_path) or below(p,target) or below(target,folder)
            or scope in~ ('parent-dir','parent') or (tool=='claude-code' and below(target,
                extract(@'(?i)^(.+)/\.claude/(?:rules/|CLAUDE\.md$)',1,p)))
        | summarize take_any(*) by node_id,path)
    | project node_id,tool,project_path,path,category,scope,size_bytes,tokens,lines,mtime,meta,row_type='file';
"""


def _governance(name: str, description: str, body: str, limit: int) -> QuerySpecV2:
    params = (("since", "datetime"), ("until", "datetime"), ("node_filter", "string"),
              ("project_filter", "string"), ("tool_filter", "string"), ("limit_rows", "long"))
    declaration = f"declare query_parameters(since:datetime, until:datetime, node_filter:string='', " \
                  f"project_filter:string='', tool_filter:string='', limit_rows:long={limit});"
    return QuerySpecV2("governance." + name, description, params, declaration + _GOV_SCOPE + body,
                       native_dynamic=True, default_limit=limit)


_GOV_TOOLS = _governance("tools", "Latest reported effective settings per node, tool and workspace",
                         _GOV_CONFIG + """
configs | where isempty(project_filter) or chosen(root)
| summarize arg_max(ts,project_path,entries),workspace_paths=make_set(project_path) by node_id,tool
| project node_id,tool,project_path,workspace_paths,ts,observed_in_window=ts>=since,config_json=tostring(entries)
""", 2000)
_GOV_FILES = _governance("files", "Current governance files with node-local repository and activity evidence",
                         _GOV_INVENTORY + "union inventory,roots", 2000)
_GOV_STACK = _governance("project_stack", "Project inputs and inherited configuration, including setting chains",
                         _GOV_CONFIG + _GOV_INVENTORY + """
let matches=configs | where chosen(root);
let fallback=configs | summarize arg_max(ts,*) by node_id,tool | join kind=leftanti matches on node_id,tool;
union inventory,roots, (union matches,fallback
    | project row_type='config',node_id,tool,project_path,ts,config_json=tostring(entries))
""", 2000)
_GOV_AGENTS = _governance("agent_runtime", "Session runtime configuration and observed file loads", """
let live=live_inflight | where selected_node(node_id) and _v<until
    | summarize arg_max(_v,_deleted,updated_at,started_at,tool) by node_id,session_id,entity_kind,entity_id
    | where not(coalesce(_deleted,false)) and updated_at>=max_of(since,until-2h)
    | summarize live_at=max(updated_at),live_start=min(started_at),live_tool=take_any(tool) by node_id,session_id;
let cohort=materialize(sessions_current | where selected_node(node_id) and not(coalesce(_deleted,false))
    | project node_id,session_id,['title'],tool,surface,project_path,repository,git_root,
        model=coalesce(final_model,initial_model),started_at,last_activity_at=coalesce(last_activity_at,ended_at,started_at)
    | join kind=fullouter live on node_id,session_id
    | extend node_id=coalesce(node_id,node_id1),session_id=coalesce(session_id,session_id1),tool=coalesce(tool,live_tool),
        is_live=isnotnull(live_at),started_at=coalesce(started_at,live_start),
        last_activity_at=max_of(last_activity_at,live_at)
    | where isnotempty(session_id) and selected_tool(tool) and last_activity_at>=since and last_activity_at<until
        and (isempty(project_filter) or chosen(project_path) or chosen(git_root) or chosen(repository))
    | order by is_live desc,last_activity_at desc,node_id asc,session_id asc | take limit_rows
    | project node_id,session_id,['title'],tool,surface,project_path,repository,model,started_at,last_activity_at,is_live);
let loads=session_loaded_files | where selected_node(node_id) and ts<until and session_id in (cohort | project session_id)
    | join kind=leftsemi cohort on node_id,session_id | invoke dedup_loaded_files()
    | summarize loaded=make_list(bag_pack('path',path,'how',how,'ts',(ts-datetime(1970-01-01))/1s,'agent_id',agent_id,
        'name',coalesce(tostring(detail.name),tostring(detail.agent_name)))) by node_id,session_id;
let switches=session_config_events | where selected_node(node_id) and ts<until and session_id in (cohort | project session_id)
    | where kind startswith 'config.' or kind in ('subagent.selected','subagent.deselected','policy_snapshot','session.tool_baseline',
        'session.permission_grants_recorded','remote_steerable_changed','model_change','mode_change','effort_change',
        'setting_change','instruction.update','session.mode_notice_delivered','mcp_servers_starting','vscode.debug.session_start')
    | join kind=leftsemi cohort on node_id,session_id | invoke dedup_config_events()
    | extend d=bag_remove_keys(detail,set_difference(bag_keys(detail),GOV_EVENT_KEYS))
    | summarize events=make_list(bag_pack('event_id',event_id,'ts',(ts-datetime(1970-01-01))/1s,'kind',kind,
        'trigger',trigger,'agent_id',agent_id,'interaction_id',interaction_id,'turn_index',turn_index,'detail',d))
        by node_id,session_id;
cohort | lookup kind=leftouter loads on node_id,session_id | lookup kind=leftouter switches on node_id,session_id
| order by is_live desc,last_activity_at desc,node_id asc,session_id asc
""".replace("GOV_EVENT_KEYS", """dynamic(["model","newModel","previousModel","selectedModel","chosenModel","reasoningEffort",
    "previousReasoningEffort","reasoningSummary","previousReasoningSummary","effort","contextTier","providerId",
    "previousProviderId","mode","newMode","previousMode","autoTier","previousAutoTier","allowAllPermissions",
    "previousAllowAllPermissions","allowAllPermissionMode","previousAllowAllPermissionMode","enabledFeatureFlags",
    "agentName","agentDisplayName","remoteSteerable","cwd","gitRoot","repository","branch","source","tools","key",
    "setting","value","previousValue","network","filesystem","ui","processContainer","urlsRevoked","urlsGranted",
    "permissionMode","authority","lifetime","instructionUpdatePersisted","servers","surface","copilotVersion"])"""), 40)


_PROCESS = _window_view("analytics.process", "Fleet-wide todo progress, blockers, plans, checkpoints, and task completions", """
let W = materialize(scoped_sessions
    | extend last_ts = coalesce(last_activity_at, ended_at, started_at)
    | where last_ts >= since and coalesce(started_at, last_ts) < until
    | project node_id, session_id, tool, ['title'],
        repository = coalesce(iff(isnotempty(repository), repository, ''), iff(isnotempty(git_root), git_root, ''), iff(isnotempty(project_path), project_path, ''), '(unassigned)'),
        started_at, last_activity_at = last_ts, task_complete = coalesce(task_complete, false),
        s_todos_total = coalesce(todos_total, long(0)), s_todos_done = coalesce(todos_completed, long(0)));
let Keys = W | project session_key(node_id, session_id);
let Digests = materialize(session_digests_current
    | where ['kind'] in ('todos', 'plan', 'task_complete', 'checkpoint', 'recovery_checkpoint')
    | where session_key(node_id, session_id) in (Keys));
let TodoDigests = Digests
    | where ['kind'] == 'todos'
    | extend dep_count = coalesce(array_length(structured.deps), 0)
    | mv-apply item = structured.items on (
        extend st = tolower(tostring(item.status)), tt = tostring(item['title'])
        | summarize
            d_total = count(),
            d_done = countif(st in ('done', 'completed', 'complete')),
            d_in_progress = countif(st in ('in_progress', 'in-progress', 'in progress', 'active', 'running')),
            d_blocked = countif(st in ('blocked', 'stuck', 'waiting', 'failed')),
            d_pending = countif(st in ('pending', 'todo', 'open', 'not_started', 'not-started', '')),
            current_todo = take_anyif(tt, st in ('in_progress', 'in-progress', 'in progress', 'active', 'running')),
            blocked_todo = take_anyif(tt, st in ('blocked', 'stuck', 'waiting', 'failed'))
    )
    | project node_id, session_id, d_total, d_done, d_in_progress, d_blocked, d_pending, dep_count, current_todo, blocked_todo;
let OtherDigests = Digests
    | where ['kind'] in ('plan', 'task_complete', 'checkpoint', 'recovery_checkpoint')
    | summarize
        has_plan = countif(['kind'] == 'plan') > 0,
        has_tc = countif(['kind'] == 'task_complete') > 0,
        checkpoints = countif(['kind'] in ('checkpoint', 'recovery_checkpoint'))
        by node_id, session_id;
let ObjCounts = autopilot_objectives_current
    | where session_key(node_id, session_id) in (Keys)
    | summarize objectives = count() by node_id, session_id;
let Enriched = materialize(W
    | lookup kind=leftouter TodoDigests on node_id, session_id
    | lookup kind=leftouter OtherDigests on node_id, session_id
    | lookup kind=leftouter ObjCounts on node_id, session_id
    | extend
        todos_total = max_of(s_todos_total, coalesce(d_total, long(0))),
        todos_done = max_of(s_todos_done, coalesce(d_done, long(0))),
        todos_in_progress = coalesce(d_in_progress, long(0)),
        todos_blocked = coalesce(d_blocked, long(0)),
        deps_count = coalesce(dep_count, long(0)),
        has_plan = coalesce(has_plan, false),
        task_complete = task_complete or coalesce(has_tc, false),
        checkpoints = coalesce(checkpoints, long(0)),
        objectives = coalesce(objectives, long(0)),
        current_todo = coalesce(current_todo, ''),
        blocked_todo = coalesce(blocked_todo, '')
    | extend todos_pending = coalesce(d_pending, max_of(long(0), todos_total - todos_done - todos_in_progress - todos_blocked)));
let Summary = Enriched
    | summarize
        sessions = count(),
        sessions_with_todos = countif(todos_total > 0),
        sessions_open_todos = countif(todos_total > 0 and todos_done < todos_total),
        sessions_blocked_todos = countif(todos_blocked > 0),
        sessions_active_todos = countif(todos_in_progress > 0),
        sessions_with_plan = countif(has_plan),
        sessions_task_complete = countif(task_complete),
        sessions_with_checkpoints = countif(checkpoints > 0),
        sessions_with_objectives = countif(objectives > 0),
        todos_total = sum(todos_total),
        todos_done = sum(todos_done),
        todos_in_progress = sum(todos_in_progress),
        todos_blocked = sum(todos_blocked),
        todos_pending = sum(todos_pending),
        deps_total = sum(deps_count)
    | extend completion_pct = iff(todos_total > 0, round(100.0 * todos_done / todos_total, 1), real(null));
let ProjTop = Enriched
    | where todos_total > 0 or has_plan or task_complete or objectives > 0
    | order by (todos_blocked > 0) desc, (todos_in_progress > 0) desc, (todos_total > todos_done) desc, last_activity_at desc, node_id asc, session_id asc
    | summarize top_sessions = make_list(bag_pack(
        'node_id', node_id, 'session_id', session_id, 'title', ['title'],
        'todos_total', todos_total, 'todos_done', todos_done, 'todos_blocked', todos_blocked
    ), 5) by repository;
let ByProject = Enriched
    | where todos_total > 0 or has_plan or task_complete or checkpoints > 0 or objectives > 0
    | summarize
        sessions = count(),
        sessions_with_todos = countif(todos_total > 0),
        sessions_open_todos = countif(todos_total > 0 and todos_done < todos_total),
        sessions_blocked_todos = countif(todos_blocked > 0),
        sessions_with_plan = countif(has_plan),
        sessions_task_complete = countif(task_complete),
        todos_total = sum(todos_total),
        todos_done = sum(todos_done),
        todos_in_progress = sum(todos_in_progress),
        todos_blocked = sum(todos_blocked),
        todos_pending = sum(todos_pending)
        by repository
    | extend completion_pct = iff(todos_total > 0, round(100.0 * todos_done / todos_total, 1), real(null))
    | lookup kind=leftouter ProjTop on repository
    | order by sessions_with_todos desc, todos_total desc, sessions_task_complete desc, repository asc
    | take 40;
let Sessions = Enriched
    | where todos_total > 0 or has_plan or objectives > 0 or checkpoints > 0
    | order by (todos_blocked > 0) desc, (todos_in_progress > 0) desc, (todos_total > 0 and todos_done < todos_total) desc,
        (todos_total > 0) desc, last_activity_at desc, node_id asc, session_id asc
    | take limit_rows;
""" + _insight_union("analytics.process", summary="Summary", by_project="ByProject", session="Sessions"), limit=100)


_SPECS: tuple[QuerySpecV2, ...] = (
    _GOV_TOOLS, _GOV_FILES, _GOV_STACK, _GOV_AGENTS,
    _NODES, _GRAPH, _PATTERNS, _LATENCY, _REPO, _TRACE,
    _RHYTHM, _FRONTIER, _CACHE_EXPIRY, _COMPACTION, _TOOL_QUADRANT, _ORCHESTRATION, _DELIVERY, _PROCESS,
    _KPIS, _MODELS, _TOOLS,
    _window_view("sessions.list", "Session list from sessions_current with capabilities and provenance", """
scoped_sessions
| where coalesce(last_activity_at,ended_at,started_at) >= since and coalesce(started_at,last_activity_at,ended_at) < until
| where isempty(repo_filter) or repository has repo_filter or project_path has repo_filter
| project
    node_id, session_id, tool, surface, client_name, source, data_quality,
    ['title'], title_source, repository, project_path, git_branch,
    started_at, ended_at, last_activity_at, end_reason,
    initial_model, final_model, initial_effort, last_mode,
    request_count, turn_count, tool_call_count, subagent_count, workflow_run_count,
    compaction_count, error_count, abort_count,
    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, thinking_tokens,
    nano_aiu, premium_requests, billed_cost_usd, estimated_list_usd, cost_quality,
    lines_added, lines_removed, files_changed, todos_total, todos_completed,
    observed_sources, capabilities
| order by coalesce(last_activity_at, started_at) desc
| take limit_rows
""", extra=(("repo_filter", "string", "''"),), native_dynamic=False),
    QuerySpecV2(
        name="sessions.detail",
        description="Complete single-session record joined with aliases, folder stats, and autopilot objectives",
        params=(("sid", "string"), ("node_filter", "string")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "");
let s = sessions_current | where session_id == sid and not(coalesce(_deleted,false)) and (isempty(node_filter) or node_id==node_filter);
let al = session_aliases | where session_id == sid and (isempty(node_filter) or node_id==node_filter) | invoke dedup_aliases()
    | summarize aliases=make_list(bag_pack('type',alias_type,'id',alias_id,'detail',detail)) by node_id,session_id;
let fld = session_folders_current | where session_id == sid and not(coalesce(_deleted,false)) and (isempty(node_filter) or node_id==node_filter)
    | project node_id,session_id,folder,files_total,bytes_total,custom_db_tables;
let ap = autopilot_objectives_current | where session_id == sid and (isempty(node_filter) or node_id==node_filter)
    | summarize objectives=make_list(bag_pack('id',objective_id,'status',status,'turns',turn_count,'nano_aiu',credit_count_nano_aiu)) by node_id,session_id;
s | lookup fld on node_id,session_id | lookup al on node_id,session_id | lookup ap on node_id,session_id
""".strip(),
    ),
    # ── Single-session deep forensic views (Hash(session_id, 64) extent pruning) ──
    QuerySpecV2(
        name="session.waterfall",
        description="Single-session causal call waterfall joining requests, thinking, tools, and fusion phases",
        params=(("sid", "string"), ("node_filter", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "", limit_rows:long = 600);
let scoped_reqs = materialize(requests | where session_id==sid and (isempty(node_filter) or node_id==node_filter)
    | invoke dedup_requests() | order by ts desc,node_id asc,request_key asc | take limit_rows);
let api_keys = scoped_reqs | where isnotempty(api_call_id) | summarize arg_max(ts,request_key) by node_id,session_id,api_call_id
    | project node_id,session_id,api_call_id,api_key=request_key;
scoped_reqs
| lookup (session_thinking | where session_id==sid and (isempty(node_filter) or node_id==node_filter) | invoke dedup_thinking()
    | lookup api_keys on node_id,session_id,api_call_id | extend request_key=coalesce(request_key,api_key) | where isnotempty(request_key)
    | summarize thinking_block_kinds=make_set(block_kind),thinking_providers=make_set(provider),visible_thinking_chars=sum(chars),
        encrypted_thinking_bytes=sum(encrypted_bytes) by node_id,session_id,request_key) on node_id,session_id,request_key
| lookup (tool_invocations | where session_id==sid and (isempty(node_filter) or node_id==node_filter) | invoke dedup_tools()
    | lookup api_keys on node_id,session_id,api_call_id | extend request_key=coalesce(request_key,api_key) | where isnotempty(request_key)
    | summarize tools=make_list(tool_name),tool_errors=countif(is_error),tool_duration_ms=sum(duration_ms),
        permission_wait_ms=sum(confirm_wait_ms) by node_id,session_id,request_key) on node_id,session_id,request_key
| lookup (fusion_phases | where session_id==sid and (isempty(node_filter) or node_id==node_filter) | invoke dedup_fusion_phases()
    | project node_id,session_id,fusion_id,fusion_phase_id=phase_id,phase_kind,fusion_verdict=verdict) on node_id,session_id,fusion_id,fusion_phase_id
| extend
    thinking_dropped_reasons = coalesce(column_ifexists("thinking_dropped_reasons", dynamic(null)), ext.thinkingDroppedReasons),
    websocket_fallback_reason = coalesce(column_ifexists("websocket_fallback_reason", ""), tostring(ext.websocketFallbackReason)),
    websocket_fallback_error_kind = coalesce(column_ifexists("websocket_fallback_error_kind", ""), tostring(ext.websocketFallbackErrorKind)),
    websocket_fallback_after_ms = coalesce(column_ifexists("websocket_fallback_after_ms", real(null)), toreal(ext.websocketFallbackAfterMs))
| project
    node_id,session_id,ts, request_key, api_call_id, source, agent_id, turn_index, interaction_id,
    phase_kind, fusion_verdict,
    model, model_raw, effort, speed, inference_geo,
    input_tokens, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens,
    output_tokens, thinking_tokens, nano_aiu, estimated_list_usd, billed_cost_usd,
    duration_ms, ttft_ms, output_ttft_ms, inter_token_latency_ms,
    thinking_provider, thinking_visible_blocks, thinking_encrypted_only_blocks,
    thinking_dropped_blocks, thinking_dropped_reasons,
    websocket_fallback_reason, websocket_fallback_error_kind, websocket_fallback_after_ms,
    thinking_providers, thinking_block_kinds, visible_thinking_chars, encrypted_thinking_bytes,
    tools, tool_errors, tool_duration_ms, permission_wait_ms,
    finish_reason, is_error, http_status, error_type, error_message
| order by ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.turns",
        description="Per-turn breakdown for one session from session_turns_current",
        params=(("sid", "string"), ("node_filter", "string")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "");
session_turns_current
| where (isempty(node_filter) or node_id==node_filter) and session_id == sid and not(coalesce(_deleted, false))
| project
    node_id, session_id, turn_index, interaction_id, agent_id, ts, ended_at, duration_ms,
    origin, agent_mode, permission_mode, aborted, abort_reason,
    own_request_count, subagent_request_count, tool_call_count,
    error_count, api_error_count, ended_with_api_error, files_changed, compactions,
    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
    thinking_tokens, thinking_chars, thinking_visible_blocks, thinking_encrypted_only_blocks,
    thinking_ms, nano_aiu, estimated_list_usd, billed_cost_usd
| order by turn_index asc, ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.timeline",
        description="Ordered forensic timeline for one session",
        params=(("sid", "string"), ("node_filter", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "", limit_rows:long = 500);
session_timeline
| where (isempty(node_filter) or node_id==node_filter) and session_id == sid
| invoke dedup_timeline()
| project node_id, session_id, seq, ts, event_type, kind, phase, agent_id, turn_index, api_call_id, tool_call_id, entity_table, entity_key, name, status, duration_ms, context_tokens, context_limit, preview
| order by seq asc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="session.workflow_dag",
        description="Workflow runs, agent DAG, and per-agent credit charges for one session",
        params=(("sid", "string"), ("node_filter", "string")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "");
let charges =
    workflow_credit_charges
    | where (isempty(node_filter) or node_id==node_filter) and session_id == sid
    | invoke dedup_workflow_charges()
    | summarize charge_count = count(), charged_nano_aiu = sum(coalesce(nano_aiu, long(0))) by node_id, session_id, run_id, agent_id = coalesce(agent_id, "");
agents_current
| where (isempty(node_filter) or node_id==node_filter) and session_id == sid and not(coalesce(_deleted, false))
| join kind=leftouter (
    workflow_runs_current
    | where (isempty(node_filter) or node_id==node_filter) and session_id == sid
    | project node_id,session_id,workflow_run_id = run_id, workflow_name, workflow_status = status, workflow_elapsed_ms = elapsed_ms
) on node_id,session_id,workflow_run_id
| join kind=leftouter charges on node_id, session_id, $left.workflow_run_id == $right.run_id, agent_id
| project
    node_id, session_id, agent_id, agent_name, agent_type, parent_agent_id, parent_tool_call_id, spawn_depth,
    workflow_run_id, workflow_name, workflow_phase_id, workflow_status,
    status, cancelled, model, requested_model, resolved_effort,
    started_at, ended_at, duration_ms, active_ms,
    request_count, tool_call_count, input_tokens, output_tokens, cache_read_tokens,
    nano_aiu, charged_nano_aiu, estimated_list_usd, error
| order by started_at asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.cache_timeline",
        description="Prompt-cache hit ratio and break-cause timeline for one session",
        params=(("sid", "string"), ("node_filter", "string")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "");
let req_cache =
    requests
    | where (isempty(node_filter) or node_id==node_filter) and session_id == sid
    | invoke dedup_requests()
    | project
        node_id,session_id,ts, ['kind'] = "request", agent_id, model,
        input_tokens, cache_read_tokens, cache_creation_tokens,
        cache_hit_pct = CACHE_PCT,
        cache_ttl_seconds, cache_expires_at,
        detail = dynamic(null);
let diag =
    cache_diagnostics
    | where (isempty(node_filter) or node_id==node_filter) and session_id == sid
    | invoke dedup_cache_diagnostics()
    | project
        node_id,session_id,ts, ['kind'], agent_id, model,
        input_tokens = long(null), cache_read_tokens = long(null), cache_creation_tokens = long(null),
        cache_hit_pct = real(null),
        cache_ttl_seconds, cache_expires_at,
        detail = pack("static_prefix_bytes", static_prefix_bytes, "dynamic_suffix_bytes", dynamic_suffix_bytes, "break_state", break_state);
union req_cache, diag
| order by ts asc
""".replace("CACHE_PCT", _CACHE_PCT).strip(),
    ),
    _window_view("session.reasoning_efficiency", "Reasoning provider and block-kind breakdown", """
window_session_thinking
| summarize
    blocks = count(),
    sessions = count_distinct(session_key(node_id,session_id)),
    visible_chars = sum(coalesce(chars, long(0))),
    encrypted_bytes = sum(coalesce(encrypted_bytes, long(0))),
    signed_blocks = countif(coalesce(has_signature, false)),
    avg_duration_ms = round(avgif(duration_ms, isnotnull(duration_ms)), 1)
  by tool, node_id=iff(isempty(sid),'',node_id), model = coalesce(model, ""), provider = coalesce(provider, ""), block_kind = coalesce(block_kind, "")
| order by blocks desc
""", extra=(("sid", "string", "''"),)),
    QuerySpecV2(
        name="session.permission_audit",
        description="Permission decisions, wait latency, sandbox bypasses, and recovery episodes",
        params=(("sid", "string"), ("node_filter", "string"), ("since", "datetime"), ("until", "datetime"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string = "", node_filter:string = "", since:datetime = datetime(2026-01-01), until:datetime = datetime(9999-12-31), limit_rows:long = 200);
permission_events
| where isempty(node_filter) or node_id==node_filter
| where (isempty(sid) or session_id == sid) and ts >= since and ts < until
| invoke dedup_permissions()
| project
    node_id, session_id, ts, tool, agent_id, tool_call_id, kind, decision, decision_source,
    wait_ms, agent_mode, permission_mode, assisted_approval_status,
    request_sandbox_bypass, sandbox_bypass_reason, human_response_kind, was_freeform,
    recovery_episode_id, intention
| order by ts desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="session.compactions",
        description="Context compaction and rollover trajectory (including failed compactions)",
        params=(("sid", "string"), ("node_filter", "string"), ("since", "datetime"), ("until", "datetime")),
        kql="""
declare query_parameters(sid:string = "", node_filter:string = "", since:datetime = datetime(2026-01-01), until:datetime = datetime(9999-12-31));
compactions_and_rollovers
| where isempty(node_filter) or node_id==node_filter
| where (isempty(sid) or session_id == sid) and ts >= since and ts < until
| invoke dedup_compactions()
| project
    node_id, session_id, ts, tool, agent_id, kind, trigger, success, outcome,
    checkpoint_no, window_id, prev_window_id,
    before_tokens, after_tokens, tokens_removed, token_limit,
    before_messages, after_messages, duration_ms,
    summarizer_model, summarizer_input_tokens, summarizer_output_tokens, error
| order by ts desc
""".strip(),
    ),
    QuerySpecV2(
        name="session.files",
        description="All file reads, edits, creates, and rewind snapshots with agent_id attribution",
        params=(("sid", "string"), ("node_filter", "string")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "");
file_events
| where (isempty(node_filter) or node_id==node_filter) and session_id == sid
| invoke dedup_file_events()
| project node_id, session_id, ts, agent_id, turn_index, tool_call_id, tool_name, action, path, lines_added, lines_removed, source, before_source, after_source
| order by ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.fusion",
        description="Fused-reply runs and phase waterfall for one session",
        params=(("sid", "string"), ("node_filter", "string")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "");
let phases =
    fusion_phases
    | where (isempty(node_filter) or node_id==node_filter) and session_id == sid
    | invoke dedup_fusion_phases()
    | order by ts asc
    | summarize phases = make_list(pack(
        "phase_id", phase_id, "phase_kind", phase_kind, "role", role,
        "model", model, "effort", effort, "status", status, "verdict", verdict,
        "duration_ms", duration_ms, "request_count", request_count,
        "nano_aiu", nano_aiu, "error_reason", error_reason
    )) by node_id,session_id,fusion_id;
fusion_runs
| where (isempty(node_filter) or node_id==node_filter) and session_id == sid
| invoke dedup_fusion_runs()
| join kind=leftouter phases on node_id,session_id,fusion_id
| project
    node_id, session_id, ts, fusion_id, interaction_id, turn_id, synthetic_model, policy, pattern,
    route_source, primary_model, primary_effort, secondary_model, judge_model,
    final_source_model, outcome, degraded_reason, routing_latency_ms,
    phase_count, duration_ms, request_count, input_tokens, output_tokens,
    cached_tokens, cache_write_tokens, nano_aiu,
    ai_credits = round(todouble(coalesce(nano_aiu, long(0))) / 1e9, 4),
    lines_added, lines_removed, phases
| order by ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.hooks",
        description="Hook executions, latency, overhead, decisions, and errors for one session",
        params=(("sid", "string"), ("node_filter", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string, node_filter:string = "", limit_rows:long = 200);
hook_executions
| where (isempty(node_filter) or node_id==node_filter) and session_id == sid
| invoke dedup_hooks()
| project
    node_id, session_id, ts, hook_call_id, hook_type, tool, source, agent_id, turn_index,
    tool_call_id, tool_name, duration_ms, overhead_ms, success, decision,
    exit_code, stop_reason, error_message, error_source,
    payload_bytes, stdout_bytes, stderr_bytes
| order by ts asc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="session.aliases",
        description="Cross-surface session aliases and spawn lineage (ahp-chat:// <-> copilotcli:/, OTel trace links)",
        params=(("sid", "string"), ("node_filter", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string = "", node_filter:string = "", limit_rows:long = 200);
session_aliases
| where isempty(node_filter) or node_id==node_filter
| where isempty(sid) or session_id == sid or alias_id has sid
| invoke dedup_aliases()
| project node_id, session_id, alias_type, alias_id, tool, first_seen_at, detail
| order by first_seen_at desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="session.process",
        description="Session todos, dependency graph, status transitions, plan.md, task_complete summaries, checkpoints, and autopilot objectives",
        params=(("sid", "string"), ("node_filter", "string")),
        native_dynamic=True,
        kql="""
declare query_parameters(sid:string, node_filter:string = "");
let S = sessions_current
    | where session_id == sid and not(coalesce(_deleted, false)) and (isempty(node_filter) or node_id == node_filter)
    | project row_type='summary', node_id, session_id, tool, ['title'], repository, project_path,
        started_at, ended_at, last_activity_at, end_reason, last_mode, task_complete,
        todos_total, todos_completed, structured=ext.todos;
let D_raw = materialize(session_digests_current
    | where session_id == sid and (isempty(node_filter) or node_id == node_filter)
    | where ['kind'] in ('todos', 'plan', 'task_complete', 'checkpoint', 'recovery_checkpoint', 'inbox'));
let O_raw = materialize(autopilot_objectives_current
    | where session_id == sid and (isempty(node_filter) or node_id == node_filter));
let hashes = toscalar(union
    (D_raw | where ['kind'] in ('plan', 'task_complete', 'checkpoint', 'recovery_checkpoint') and isnotempty(blob_hash) | project blob_hash),
    (O_raw | where isnotempty(completion_summary_blob_hash) | project blob_hash=completion_summary_blob_hash)
    | summarize make_set(blob_hash));
let blobs = materialize(blob_texts(hashes) | project blob_hash, content);
let D = D_raw
    | join kind=leftouter blobs on blob_hash
    | project row_type='digest', node_id, session_id, agent_id, ['kind'], seq, ts, tool, ['title'],
        preview, content, blob_hash, size_bytes, event_id, structured;
let O = O_raw
    | join kind=leftouter blobs on $left.completion_summary_blob_hash == $right.blob_hash
    | project row_type='objective', node_id, session_id, objective_id, status, autopilot_origin,
        turn_count, continuation_count, resume_count, token_count, credit_count_nano_aiu,
        pause_reason, created_at, updated_at, preview=objective_preview, content;
let TL = session_timeline
    | where session_id == sid and (isempty(node_filter) or node_id == node_filter)
    | where ['kind'] in ('todo', 'plan') or event_type in (
        'todo.update', 'session.task_complete', 'session.plan_changed',
        'session.mode_changed', 'session.autopilot_objective_changed')
    | invoke dedup_timeline()
    | order by seq asc
    | take 400
    | project row_type='milestone', node_id, session_id, seq, ts, event_type, ['kind'],
        agent_id, turn_index, tool_call_id, name, status, preview;
let TodoCalls = materialize(tool_invocations
    | where session_id == sid and (isempty(node_filter) or node_id == node_filter)
    | where tool_name in~ ('sql', 'update_todo', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'update_plan', 'manage_todo_list')
    | invoke dedup_tools()
    | where tool_name !~ 'sql'
        or command_sub has 'todos' or command_sub has 'todo_deps'
        or target has 'todos' or target has 'todo_deps'
    | order by ts asc
    | take 300);
let TodoIO = materialize(tool_io_text
    | where session_id == sid and (isempty(node_filter) or node_id == node_filter)
    | where tool_call_id in (TodoCalls | project tool_call_id)
    | invoke dedup_tool_io()
    | project node_id, session_id, tool_call_id, input, result_preview, input_blob_hash);
let InputHashes = toscalar(TodoIO | where isnotempty(input_blob_hash) | summarize make_set(input_blob_hash));
let InputBlobs = blob_texts(InputHashes) | project input_blob_hash=blob_hash, input_blob=content;
let TC = TodoCalls
    | join kind=leftouter TodoIO on node_id, session_id, tool_call_id
    | join kind=leftouter InputBlobs on input_blob_hash
    | project row_type='todo_call', node_id, session_id, ts, completed_at, agent_id, turn_index,
        tool_call_id, tool_name, is_error, target, command_name, command_sub,
        input, result_preview, input_blob;
union S, D, O, TL, TC
""".strip(),
    ),
    QuerySpecV2(
        name="ops.mv_health",
        description="Live health, enablement, and materialization lag of all Layout 15 native materialized views",
        params=(),
        is_mgmt=True,
        kql=".show materialized-views | project Name, SourceTable, IsEnabled, IsHealthy, MaterializedTo, LastRun, LastRunResult, EffectiveDateTime | order by Name asc",
    ),
    _SKILLS, _FUSION, _HOOKS,
    QuerySpecV2(
        name="live.inflight",
        description="Currently running turns, tools, and subagents from live_inflight (2h TTL)",
        params=(("max_age_minutes", "long"), ("node_filter", "string"), ("tool_filter", "string")),
        kql="""
declare query_parameters(max_age_minutes:long = 30, node_filter:string='', tool_filter:string='');
live_inflight
| where isempty(node_filter) or node_id==node_filter
| summarize arg_max(_v, *) by node_id, session_id, entity_kind, entity_id
| where not(coalesce(_deleted, false))
| where isempty(tool_filter) or tool in (split(tool_filter,','))
| where updated_at >= ago(1m * max_age_minutes)
| project node_id, session_id, entity_kind, entity_id, tool, agent_id, started_at, updated_at, status, name, detail
| order by updated_at desc
""".strip(),
    ),
    QuerySpecV2(
        name="ops.schema_drift",
        description="Upstream tool schema drift and unmapped event/key inventory from schema_observations_current",
        params=(("only_unknown", "bool"), ("node_filter", "string"), ("tool_filter", "string")),
        kql="""
declare query_parameters(only_unknown:bool = true, node_filter:string='', tool_filter:string='');
schema_observations_current
| where (isempty(node_filter) or node_id==node_filter) and (isempty(tool_filter) or tool in (split(tool_filter,',')))
| where not(only_unknown) or array_length(unknown_keys) > 0
| project node_id, tool, cli_version, source_kind, entity_type, unknown_count = array_length(unknown_keys), unknown_keys, observed_count = array_length(observed_keys), sample_count, first_seen_at, last_seen_at
| order by unknown_count desc, sample_count desc
""".strip(),
    ),
    QuerySpecV2(
        name="verify.ground_truth",
        description="Physical rows, canonical facts and data quality; duplicate ratios are surplus rows divided by physical rows",
        params=(),
        kql="""
let req_check = requests | invoke dedup_requests() | summarize
    total_requests = count(),
    copilot_usage_reqs = countif(tool in ("copilot-cli", "copilot-desktop") and source == "usage_record"),
    copilot_usage_with_api_id = countif(tool in ("copilot-cli", "copilot-desktop") and source == "usage_record" and isnotempty(api_call_id)),
    zero_http_sentinels = countif(http_status == 0),
    zero_thinking_ms = countif(thinking_ms == 0.0),
    epoch0_req_ts = countif(ts <= datetime(1970-01-02)),
    unknown_models = countif(model == "unknown"),
    non_canonical_claude = countif(model startswith "claude-" and model contains ".");
let sess_check = sessions_current | where not(coalesce(_deleted, false)) | summarize
    total_sessions = count(),
    tools = dcount(tool),
    epoch0_sess_ts = countif(isnotnull(started_at) and started_at <= datetime(1970-01-02)),
    epoch0_last_ts = countif(isnotnull(last_activity_at) and last_activity_at <= datetime(1970-01-02)),
    non_canonical_sess_model = countif(initial_model startswith "claude-" and initial_model contains ".");
let think_check = session_thinking | invoke dedup_thinking() | summarize
    total_thinking = count(),
    anth_visible = countif(provider == "anthropic-messages" and block_kind == "visible"),
    anth_redacted = countif(provider == "anthropic-messages" and block_kind == "redacted"),
    anth_encrypted_only_bug = countif(provider == "anthropic-messages" and block_kind == "encrypted_only"),
    legacy_anth_signature = countif(provider == "legacy-flat" and coalesce(has_signature, false));
let skill_check = skill_uses | invoke dedup_skill_uses() | summarize
    total_skills = count(),
    invoked_skills = countif(event_kind == "invoked"),
    ref_skills = countif(event_kind == "invoked_ref"),
    delivered_ref_skills = countif(event_kind == "context_delivered_ref"),
    embedding_skills = countif(event_kind == "embedding_retrieved");
let tool_check = tool_invocations | invoke dedup_tools() | summarize total_tools=count();
let alias_check = session_aliases | invoke dedup_aliases() | summarize
    total_aliases = count(),
    ahp_chats = countif(alias_type == "ahp_chat"),
    ahp_spawns = countif(alias_type == "ahp_spawn_lineage");
req_check | extend _k = 1
| join kind=inner (sess_check | extend _k = 1) on _k
| join kind=inner (think_check | extend _k = 1) on _k
| join kind=inner (skill_check | extend _k = 1) on _k
| join kind=inner (tool_check | extend _k = 1) on _k
| join kind=inner (alias_check | extend _k = 1) on _k
| project-away _k, _k1, _k2, _k3, _k4, _k5
| extend canonical_requests=total_requests,canonical_tools=total_tools,canonical_skills=total_skills,
    canonical_thinking=total_thinking,canonical_aliases=total_aliases,
    physical_requests=toscalar(requests | count),physical_tools=toscalar(tool_invocations | count),
    physical_thinking=toscalar(session_thinking | count),physical_skills=toscalar(skill_uses | count),
    physical_aliases=toscalar(session_aliases | count)
| extend request_duplicate_ratio=iff(physical_requests>0,1.0-todouble(total_requests)/physical_requests,real(null)),
    tool_duplicate_ratio=iff(physical_tools>0,1.0-todouble(total_tools)/physical_tools,real(null)),
    thinking_duplicate_ratio=iff(physical_thinking>0,1.0-todouble(total_thinking)/physical_thinking,real(null)),
    skill_duplicate_ratio=iff(physical_skills>0,1.0-todouble(total_skills)/physical_skills,real(null)),
    alias_duplicate_ratio=iff(physical_aliases>0,1.0-todouble(total_aliases)/physical_aliases,real(null))
""".strip(),
    ),
)

QUERIES_V2: Mapping[str, QuerySpecV2] = MappingProxyType({
    q.name: q if q.is_mgmt else replace(q, kql=with_functions(q.kql)) for q in _SPECS
})
