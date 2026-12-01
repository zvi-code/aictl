// Where a name leads: the address change that shows what a tool, model, project, repository or node names, for
// navigate(). A tool, model, project or repository opens the board filtered to it, in the scope the page is in; a node
// switches to that node's scope on the same screen.
import { scopeParam, type UrlPatch } from '../data/urlState'
import { clearDrawer } from './viewState'

const board = { ...clearDrawer, screen: null, sel: null } as const

/** The board with only this tool's sessions (the tool picker's `tools` key). */
export const toolPatch = (tool: string): UrlPatch => ({ ...board, tools: tool })
/** The board with the model filter set to this model id. */
export const modelPatch = (model: string): UrlPatch => ({ ...board, model })
/** The board kept to this project folder. */
export const projectPatch = (path: string): UrlPatch => ({ ...board, project: [path], repo: null })
/** The board kept to the projects of this repository (its work tree root). */
export const repoPatch = (root: string): UrlPatch => ({ ...board, repo: [root], project: null })
/** This screen in one node's scope. */
export const nodePatch = (id: string): UrlPatch => ({ ...clearDrawer, scope: 'node', node_id: id })
/** The Settings screen of the node that serves the page (This node scope). */
export const thisNodeSettings = (): UrlPatch => ({ ...clearDrawer, scope: scopeParam('local'), node_id: null, screen: 'settings' })
