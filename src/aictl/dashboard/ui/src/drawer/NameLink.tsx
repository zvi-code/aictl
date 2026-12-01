import type { JSX } from '@solidjs/web'
import type { UrlPatch } from '../data/urlState'
import { projectName, toolDisplayName } from '../design/format'
import { modelPatch, nodePatch, projectPatch, toolPatch } from '../shell/links'
import { nextAddress } from '../shell/viewState'
import styles from './drawer.module.css'

/**
 * A name a session's drawer draws, as a link to what it names: the board filtered to a model, a tool or a project, or a
 * node's scope. It opens in a new browser tab, so the drawer keeps its place (as the Flow pane's names do).
 */
export function BoardLink(props: { patch: UrlPatch; title: string; class?: string; children: JSX.Element; data?: string }) {
  return <a class={props.class ?? styles.nameLink} href={nextAddress(props.patch)} target="_blank" rel="noopener"
    title={props.title} data-name-link={props.data}>{props.children}</a>
}

export function ModelLink(props: { model: string; class?: string }) {
  return <BoardLink patch={modelPatch(props.model)} class={props.class} data="model"
    title={`Model ${props.model}: opens the board filtered to it in a new browser tab`}>{props.model}</BoardLink>
}

/** An AI tool (Claude Code, Copilot CLI, …): its label, linking to the board of its sessions. */
export function ToolLink(props: { tool: string; label?: string; class?: string }) {
  return <BoardLink patch={toolPatch(props.tool)} class={props.class} data="tool"
    title={`${props.label ?? props.tool}: opens the board of its sessions in a new browser tab`}>{props.label ?? props.tool}</BoardLink>
}

export function ProjectLink(props: { project: string; class?: string }) {
  return <BoardLink patch={projectPatch(props.project)} class={props.class} data="project"
    title={`${props.project}\nOpens the board kept to this project in a new browser tab`}>{projectName(props.project)}</BoardLink>
}

/** A tool call's tool by its display name ("batch (server id 1a59c906)" for an MCP tool of a server known by its id),
 * opening the tool's detail (its calls, failures and sessions) in the drawer. */
export function ToolName(props: { name: string; open: (detail: { type: 'tool'; name: string }) => void; class?: string }) {
  return <button type="button" class={props.class ?? styles.nameLink} data-tool-name={props.name}
    title={`${props.name}\nOpen the tool: its calls, failures and sessions`} onClick={() => props.open({ type: 'tool', name: props.name })}>
    {toolDisplayName(props.name)}</button>
}

/** A node by its host name, linking to that node's scope; `label` reads before the name ("Node: mini"). */
export function NodeLink(props: { node: string; title: string; label?: string; class?: string }) {
  return <BoardLink patch={nodePatch(props.node)} class={props.class} data="node"
    title={`${props.title}\nOpens this node's scope in a new browser tab`}>{props.label}{props.node}</BoardLink>
}
