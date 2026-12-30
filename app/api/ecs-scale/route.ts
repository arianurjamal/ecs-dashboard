export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const revalidate = 0

import { type NextRequest, NextResponse } from "next/server"
import { UpdateServiceCommand } from "@aws-sdk/client-ecs"
import { createECSClient } from "@/lib/aws-config"
import { servicesRateLimiter, getClientIdentifier, isAllowedCluster } from "@/lib/rate-limit"

const MAX_DESIRED_COUNT = 50
const SERVICE_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,255}$/

interface ScaleRequest {
  clusterName?: string
  serviceName?: string
  desiredCount?: number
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
          resetTime: rateLimitResult.resetTime,
          blockUntil: rateLimitResult.blockUntil,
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

    let body: ScaleRequest
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }

    const { clusterName, serviceName, desiredCount } = body

    if (!clusterName || !isAllowedCluster(clusterName)) {
      return NextResponse.json({ error: "Invalid or missing cluster name" }, { status: 400 })
    }

    if (!serviceName || typeof serviceName !== "string" || !SERVICE_NAME_PATTERN.test(serviceName)) {
      return NextResponse.json({ error: "Invalid or missing service name" }, { status: 400 })
    }

    if (
      typeof desiredCount !== "number" ||
      !Number.isInteger(desiredCount) ||
      desiredCount < 0 ||
      desiredCount > MAX_DESIRED_COUNT
    ) {
      return NextResponse.json(
        { error: `desiredCount must be an integer between 0 and ${MAX_DESIRED_COUNT}` },
        { status: 400 }
      )
    }

    const ecsClient = createECSClient()
    const response = await ecsClient.send(
      new UpdateServiceCommand({
        cluster: clusterName,
        service: serviceName,
        desiredCount,
      })
    )

    const updatedDesired = response.service?.desiredCount ?? desiredCount
    const updatedRunning = response.service?.runningCount ?? 0
    const updatedPending = response.service?.pendingCount ?? 0

    return NextResponse.json({
      serviceName,
      clusterName,
      desiredCount: updatedDesired,
      runningCount: updatedRunning,
      pendingCount: updatedPending,
      success: true,
      message: `Desired count updated to ${updatedDesired}`,
    })
  } catch (error) {
    console.error("Error in ECS scale API:", error)

    let errorMessage = "Failed to update desired task count"
    let status = 500

    if (error instanceof Error) {
      if (error.name === "ServiceNotFoundException") {
        errorMessage = "Service not found"
        status = 404
      } else if (error.name === "ClusterNotFoundException") {
        errorMessage = "Cluster not found"
        status = 404
      } else if (error.name === "AccessDeniedException") {
        errorMessage = "Access denied - insufficient permissions"
        status = 403
      } else if (error.name === "InvalidParameterException") {
        errorMessage = error.message || "Invalid parameters provided"
        status = 400
      } else if (error.message.includes("Missing required AWS environment variables")) {
        errorMessage = "AWS credentials not configured properly"
      } else {
        errorMessage = error.message
      }
    }

    return NextResponse.json(
      {
        error: errorMessage,
        region: process.env.AWS_REGION,
        timestamp: new Date().toISOString(),
      },
      { status }
    )
  }
}
