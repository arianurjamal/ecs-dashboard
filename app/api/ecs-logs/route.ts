export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const revalidate = 0

import { type NextRequest, NextResponse } from "next/server"
import {
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  ListTasksCommand,
  type TaskDefinition,
} from "@aws-sdk/client-ecs"
import { FilterLogEventsCommand, GetLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs"
import { createCloudWatchLogsClient, createECSClient } from "@/lib/aws-config"
import { getClientIdentifier, isAllowedCluster, servicesRateLimiter } from "@/lib/rate-limit"

const SERVICE_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,255}$/
const MAX_TASKS = 20
const MAX_FILTER_LENGTH = 256
const STARTUP_EVENT_LIMIT = 300
const FILTER_EVENT_LIMIT = 200
const MAX_EMPTY_FILTER_PAGES = 3

interface LogsRequest {
  clusterName?: string
  serviceName?: string
  filterPattern?: string
}

interface TaskLogResult {
  taskId: string
  lastStatus: string
  startedAt: string | null
  logGroupName: string | null
  logStreamName: string | null
  events: Array<{ timestamp: string | null; message: string }>
  error?: string
}

function getAwsLogsConfig(taskDef: TaskDefinition | undefined) {
  const container = taskDef?.containerDefinitions?.find(
    (c) => c.logConfiguration?.logDriver === "awslogs"
  )
  const options = container?.logConfiguration?.options
  if (!container?.name || !options?.["awslogs-group"]) {
    return null
  }
  return {
    containerName: container.name,
    logGroupName: options["awslogs-group"],
    streamPrefix: options["awslogs-stream-prefix"] || "ecs",
  }
}

export async function POST(request: NextRequest) {
  try {
    const clientId = getClientIdentifier(request)
    const rateLimitResult = servicesRateLimiter.check(clientId)

    if (!rateLimitResult.allowed) {
      return NextResponse.json(
        {
          error: rateLimitResult.blockUntil
            ? `Too many requests. Blocked until ${new Date(rateLimitResult.blockUntil).toLocaleString()}`
            : `Rate limit exceeded. Try again after ${new Date(rateLimitResult.resetTime!).toLocaleString()}`,
        },
        {
          status: 429,
          headers: {
            "Retry-After": rateLimitResult.blockUntil
              ? Math.ceil((rateLimitResult.blockUntil - Date.now()) / 1000).toString()
              : "60",
          },
        }
      )
    }

    let body: LogsRequest
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }

    const { clusterName, serviceName } = body
    const filterPattern = typeof body.filterPattern === "string" ? body.filterPattern.trim() : ""

    if (!clusterName || !isAllowedCluster(clusterName)) {
      return NextResponse.json({ error: "Invalid or missing cluster name" }, { status: 400 })
    }

    if (!serviceName || typeof serviceName !== "string" || !SERVICE_NAME_PATTERN.test(serviceName)) {
      return NextResponse.json({ error: "Invalid or missing service name" }, { status: 400 })
    }

    if (filterPattern.length > MAX_FILTER_LENGTH) {
      return NextResponse.json(
        { error: `filterPattern too long (max ${MAX_FILTER_LENGTH} characters)` },
        { status: 400 }
      )
    }

    const ecsClient = createECSClient()
    const logsClient = createCloudWatchLogsClient()

    const listTasksRes = await ecsClient.send(
      new ListTasksCommand({
        cluster: clusterName,
        serviceName,
        desiredStatus: "RUNNING",
        maxResults: MAX_TASKS,
      })
    )

    const taskArns = listTasksRes.taskArns ?? []
    if (taskArns.length === 0) {
      return NextResponse.json({
        clusterName,
        serviceName,
        filterPattern,
        logGroupName: null,
        tasks: [],
      })
    }

    const describeTasksRes = await ecsClient.send(
      new DescribeTasksCommand({
        cluster: clusterName,
        tasks: taskArns,
      })
    )

    const describedTasks = (describeTasksRes.tasks ?? []).sort(
      (a, b) => (b.startedAt?.getTime() ?? 0) - (a.startedAt?.getTime() ?? 0)
    )

    // Cache task definitions within the request since tasks typically share one ARN.
    const taskDefCache = new Map<string, ReturnType<typeof getAwsLogsConfig>>()
    for (const task of describedTasks) {
      const arn = task.taskDefinitionArn
      if (!arn || taskDefCache.has(arn)) continue
      const tdRes = await ecsClient.send(new DescribeTaskDefinitionCommand({ taskDefinition: arn }))
      taskDefCache.set(arn, getAwsLogsConfig(tdRes.taskDefinition))
    }

    const tasks: TaskLogResult[] = await Promise.all(
      describedTasks.map(async (task) => {
        const taskId = task.taskArn?.split("/").pop() || "unknown"
        const startedAt = task.startedAt ? task.startedAt.toISOString() : null
        const logsConfig = task.taskDefinitionArn ? taskDefCache.get(task.taskDefinitionArn) : null

        if (!logsConfig) {
          return {
            taskId,
            lastStatus: task.lastStatus || "UNKNOWN",
            startedAt,
            logGroupName: null,
            logStreamName: null,
            events: [],
            error: "Container log driver is not configured as awslogs",
          }
        }

        const logStreamName = `${logsConfig.streamPrefix}/${logsConfig.containerName}/${taskId}`

        try {
          let events: Array<{ timestamp: string | null; message: string }> = []

          if (filterPattern) {
            let nextToken: string | undefined
            const startTime = task.startedAt ? task.startedAt.getTime() - 60_000 : undefined

            for (let page = 0; page < MAX_EMPTY_FILTER_PAGES; page++) {
              const filtered = await logsClient.send(
                new FilterLogEventsCommand({
                  logGroupName: logsConfig.logGroupName,
                  logStreamNames: [logStreamName],
                  filterPattern,
                  startTime,
                  limit: FILTER_EVENT_LIMIT,
                  nextToken,
                })
              )
              events = (filtered.events ?? []).map((ev) => ({
                timestamp: ev.timestamp ? new Date(ev.timestamp).toISOString() : null,
                message: ev.message ?? "",
              }))
              nextToken = filtered.nextToken
              if (events.length > 0 || !nextToken) break
            }
          } else {
            const logRes = await logsClient.send(
              new GetLogEventsCommand({
                logGroupName: logsConfig.logGroupName,
                logStreamName,
                startFromHead: true,
                limit: STARTUP_EVENT_LIMIT,
              })
            )
            events = (logRes.events ?? []).map((ev) => ({
              timestamp: ev.timestamp ? new Date(ev.timestamp).toISOString() : null,
              message: ev.message ?? "",
            }))
          }

          return {
            taskId,
            lastStatus: task.lastStatus || "UNKNOWN",
            startedAt,
            logGroupName: logsConfig.logGroupName,
            logStreamName,
            events,
          }
        } catch (err) {
          const message =
            err instanceof Error
              ? err.name === "ResourceNotFoundException"
                ? `Log stream not found: ${logsConfig.logGroupName} / ${logStreamName}`
                : err.name === "AccessDeniedException"
                  ? "Access denied reading CloudWatch Logs"
                  : err.message
              : "Failed to fetch task logs"

          return {
            taskId,
            lastStatus: task.lastStatus || "UNKNOWN",
            startedAt,
            logGroupName: logsConfig.logGroupName,
            logStreamName,
            events: [],
            error: message,
          }
        }
      })
    )

    const logGroupName = tasks.find((t) => t.logGroupName)?.logGroupName ?? null

    return NextResponse.json({
      clusterName,
      serviceName,
      filterPattern,
      logGroupName,
      tasks,
    })
  } catch (error) {
    console.error("Error in ECS logs API:", error)

    let errorMessage = "Failed to fetch CloudWatch logs"
    let status = 500

    if (error instanceof Error) {
      if (error.name === "AccessDeniedException") {
        errorMessage = "Access denied - check ecs:ListTasks/DescribeTasks/DescribeTaskDefinition and logs:GetLogEvents/FilterLogEvents permissions"
        status = 403
      } else if (error.name === "ClusterNotFoundException" || error.name === "ServiceNotFoundException") {
        errorMessage = error.message
        status = 404
      } else {
        errorMessage = error.message
      }
    }

    return NextResponse.json(
      {
        error: errorMessage,
        timestamp: new Date().toISOString(),
      },
      { status }
    )
  }
}
