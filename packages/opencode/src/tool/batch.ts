import { Tool } from "./tool"
import DESCRIPTION from "./batch.txt"
import z from "zod"
import { Session } from "../session"
import { Bus } from "../bus"
import { MessageV2 } from "../session/message-v2"
import { Identifier } from "../id/id"
import { Agent } from "../agent/agent"
import { SessionLock } from "../session/lock"
import { SessionPrompt } from "../session/prompt"

export const BatchTool = Tool.define("batch", async () => {
  const agents = await Agent.list().then((x) => x.filter((a) => a.mode !== "primary"))
  const description = DESCRIPTION.replace(
    "{agents}",
    agents
      .map((a) => `- ${a.name}: ${a.description ?? "This subagent should only be called manually by the user."}`)
      .join("\n"),
  )
  return {
    description,
    parameters: z.object({
      tasks: z
        .array(
          z.object({
            description: z.string().describe("A short (3-5 words) description of the task"),
            prompt: z.string().describe("The task for the agent to perform"),
            subagent_type: z.string().describe("The type of specialized agent to use for this task"),
          }),
        )
        .describe("Array of tasks to execute in parallel"),
    }),
    async execute(params, ctx) {
      const msg = await Session.getMessage({ sessionID: ctx.sessionID, messageID: ctx.messageID })
      if (msg.info.role !== "assistant") throw new Error("Not an assistant message")

      const model = (await Agent.get(params.tasks[0].subagent_type)).model ?? {
        modelID: msg.info.modelID,
        providerID: msg.info.providerID,
      }

      // Execute all tasks in parallel
      const taskPromises = params.tasks.map(async (task, index) => {
        const agent = await Agent.get(task.subagent_type)
        if (!agent) throw new Error(`Unknown agent type: ${task.subagent_type} is not a valid agent type`)

        const session = await Session.create({
          parentID: ctx.sessionID,
          title: task.description + ` (@${agent.name} subagent)`,
        })

        const messageID = Identifier.ascending("message")
        const parts: Record<string, MessageV2.ToolPart> = {}
        const unsub = Bus.subscribe(MessageV2.Event.PartUpdated, async (evt) => {
          if (evt.properties.part.sessionID !== session.id) return
          if (evt.properties.part.messageID === messageID) return
          if (evt.properties.part.type !== "tool") return
          parts[evt.properties.part.id] = evt.properties.part
        })

        const agentModel = agent.model ?? model

        ctx.abort.addEventListener("abort", () => {
          SessionLock.abort(session.id)
        })

        try {
          const result = await SessionPrompt.prompt({
            messageID,
            sessionID: session.id,
            model: {
              modelID: agentModel.modelID,
              providerID: agentModel.providerID,
            },
            agent: agent.name,
            tools: {
              todowrite: false,
              todoread: false,
              task: false,
              batch: false, // Prevent recursive batch calls
              ...agent.tools,
            },
            parts: [
              {
                id: Identifier.ascending("part"),
                type: "text",
                text: task.prompt,
              },
            ],
          })

          let all = await Session.messages(session.id)
          all = all.filter((x) => x.info.role === "assistant")
          all = all.flatMap((msg) => msg.parts.filter((x: any) => x.type === "tool") as MessageV2.ToolPart[])

          return {
            index,
            description: task.description,
            subagent: agent.name,
            sessionId: session.id,
            summary: all,
            output: (result.parts.findLast((x: any) => x.type === "text") as any)?.text ?? "",
          }
        } finally {
          unsub()
        }
      })

      // Wait for all tasks to complete
      const results = await Promise.all(taskPromises)

      // Sort results by original index to maintain order
      results.sort((a, b) => a.index - b.index)

      // Build combined output
      const combinedOutput = results
        .map(
          (r) =>
            `### ${r.description} (@${r.subagent})\n` +
            `Session: ${r.sessionId}\n\n` +
            `${r.output}\n`,
        )
        .join("\n---\n\n")

      ctx.metadata({
        title: `Executed ${results.length} tasks in parallel`,
        metadata: {
          tasks: results.map((r) => ({
            description: r.description,
            subagent: r.subagent,
            sessionId: r.sessionId,
            summary: r.summary,
          })),
        },
      })

      return {
        title: `Executed ${results.length} tasks in parallel`,
        metadata: {
          tasks: results.map((r) => ({
            description: r.description,
            subagent: r.subagent,
            sessionId: r.sessionId,
            summary: r.summary,
          })),
        },
        output: combinedOutput,
      }
    },
  }
})
