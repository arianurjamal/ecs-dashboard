"use client"

import { useEffect, useState } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { FALLBACK_CLUSTER_DATA, FALLBACK_AWS_HEALTH } from "@/lib/fallback-data"
import { APICache, DataCache } from "@/lib/cache"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  RefreshCw,
  Server,
  Activity,
  AlertCircle,
  CheckCircle,
  Clock,
  RotateCcw,
  Loader2,
  Wifi,
  WifiOff,
  Terminal,
  BarChart3,
  Plus,
  Minus,
  SlidersHorizontal,
  ScrollText,
} from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"

interface ServiceMetrics {
  cpu: {
    value: string | null
    unit: string
    timestamp: string | null
  }
  memory: {
    value: string | null
    unit: string
    timestamp: string | null
  }
}

interface ServiceStatus {
  serviceName: string
  serviceArn: string
  status: string
  runningCount: number
  pendingCount: number
  desiredCount: number
  taskDefinition: string
  platformVersion?: string
  createdAt?: string
  cpuSpec?: string | null
  memorySpec?: string | null
  lastDeployment?: {
    status: string
    createdAt: string
    taskDefinition: string
  }
  metrics?: ServiceMetrics
}

interface ClusterData {
  clusterName: string
  status: string
  activeServicesCount: number
  runningTasksCount: number
  pendingTasksCount: number
  services: ServiceStatus[]
  error?: string
}

interface UpdateResult {
  serviceName: string
  success: boolean
  message: string
}

interface AWSHealthStatus {
  status: string
  message: string
  region: string
  timestamp: string
}

interface TaskLogEntry {
  taskId: string
  lastStatus: string
  startedAt: string | null
  logGroupName: string | null
  logStreamName: string | null
  events: Array<{ timestamp: string | null; message: string }>
  error?: string
}

const CLUSTER_LOG_FILTER = "?JGroups ?Infinispan ?ISPN ?GMS ?members"
const CLUSTER_LOG_HIGHLIGHT = /jgroups|infinispan|ispn|gms|members/i

export default function ECSStatusDashboard() {
  // Initialize with fallback data for better loading experience and build compatibility
  const [clusters, setClusters] = useState<ClusterData[]>(FALLBACK_CLUSTER_DATA)
  const [selectedCluster, setSelectedCluster] = useState<string>("kairos-pay-cluster-ecs-iac")
  const [selectedServices, setSelectedServices] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [updating, setUpdating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [updateResults, setUpdateResults] = useState<UpdateResult[]>([])
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const [awsHealth, setAwsHealth] = useState<AWSHealthStatus | null>(FALLBACK_AWS_HEALTH)
  const [statusFilter, setStatusFilter] = useState<string | null>(null)
  const [loadingMetrics, setLoadingMetrics] = useState<Set<string>>(new Set())
  const [metricsData, setMetricsData] = useState<Map<string, ServiceMetrics>>(new Map())
  const [scaleTarget, setScaleTarget] = useState<ServiceStatus | null>(null)
  const [desiredCountInput, setDesiredCountInput] = useState<string>("0")
  const [scaling, setScaling] = useState(false)
  const [scaleError, setScaleError] = useState<string | null>(null)
  const [logsTarget, setLogsTarget] = useState<ServiceStatus | null>(null)
  const [logsFilter, setLogsFilter] = useState<string>("")
  const [logsData, setLogsData] = useState<{ logGroupName: string | null; tasks: TaskLogEntry[] } | null>(null)
  const [loadingLogs, setLoadingLogs] = useState(false)
  const [logsError, setLogsError] = useState<string | null>(null)

  const MAX_DESIRED_COUNT = 50

  const clusterNames = ["kairos-pay-cluster-ecs-iac", "kairos-his-cluster-ecs-iac", "kairos-pas-cluster-ecs-iac", "kairos-fe-cluster-ecs-iac"]

  const checkAWSHealth = async () => {
    try {
      const response = await fetch("/api/aws-health")
      const healthData = await response.json()
      setAwsHealth(healthData)
    } catch (err) {
      console.error("Failed to check AWS health:", err)
      setAwsHealth({
        status: "error",
        message: "Failed to check AWS connection",
        region: "ap-southeast-3",
        timestamp: new Date().toISOString(),
      })
    }
  }

  const fetchServiceMetrics = async (serviceName: string, clusterName: string) => {
    const serviceKey = `${clusterName}:${serviceName}`

    setLoadingMetrics(prev => new Set(prev).add(serviceKey))

    try {
      const response = await fetch("/api/ecs-metrics", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          serviceName,
          clusterName,
        }),
      })

      if (!response.ok) {
        throw new Error("Failed to fetch metrics")
      }

      const data = await response.json()

      setMetricsData(prev => {
        const newMap = new Map(prev)
        newMap.set(serviceKey, {
          cpu: data.cpu,
          memory: data.memory,
        })
        return newMap
      })
    } catch (err) {
      console.error("Failed to fetch metrics:", err)
    } finally {
      setLoadingMetrics(prev => {
        const newSet = new Set(prev)
        newSet.delete(serviceKey)
        return newSet
      })
    }
  }

  const fetchAllServiceMetrics = async (clusterName: string, services: ServiceStatus[]) => {
    const metricsPromises = services
      .filter(service => service.runningCount > 0)
      .map(service => fetchServiceMetrics(service.serviceName, clusterName))

    await Promise.all(metricsPromises)
  }

  const fetchECSStatus = async (forceRefresh = false) => {
    try {
      setLoading(true)
      setError(null)

      // Try cache first unless force refresh is requested
      if (!forceRefresh) {
        const cachedData = DataCache.get<ClusterData[]>('ecs-status')
        if (cachedData && cachedData.length > 0) {
          setClusters(cachedData)
          setLastUpdated(new Date())
          setLoading(false)
          return
        }
      }

      // Clear cache if force refresh
      if (forceRefresh) {
        DataCache.remove('ecs-status')
      }

      // Add retry logic with exponential backoff
      let retries = 3
      let response: Response | null = null

      while (retries > 0) {
        try {
          response = await fetch("/api/ecs-status", {
            headers: {
              'Cache-Control': 'no-cache',
              'Pragma': 'no-cache',
            },
            signal: AbortSignal.timeout(30000), // 30 second timeout
          })
          break
        } catch (fetchError) {
          retries--
          if (retries === 0) {
            throw fetchError
          }
          // Wait before retry with exponential backoff
          await new Promise(resolve => setTimeout(resolve, (4 - retries) * 1000))
        }
      }

      if (!response) {
        throw new Error("Failed to fetch data after retries")
      }

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data.error || "Failed to fetch ECS status")
      }

      // Cache the successful response
      DataCache.set('ecs-status', data, 5 * 60 * 1000) // Cache for 5 minutes

      setClusters(data)
      setLastUpdated(new Date())

      // Set first cluster as default if none selected
      if (!selectedCluster && data.length > 0) {
        setSelectedCluster(data[0].clusterName)
      }

      // Clear filter when data refreshes
      setStatusFilter(null)
    } catch (err) {
      console.error('ECS Status fetch error:', err)

      let errorMessage = "An error occurred"
      if (err instanceof Error) {
        if (err.name === 'TimeoutError') {
          errorMessage = "Request timed out - please check your connection"
        } else if (err.message.includes('fetch')) {
          errorMessage = "Network error - please check your connection"
        } else {
          errorMessage = err.message
        }
      }

      setError(errorMessage)

      // If we have cached data, use it as fallback
      const cachedData = DataCache.get<ClusterData[]>('ecs-status')
      if (cachedData && cachedData.length > 0) {
        setClusters(cachedData)
        setError(`${errorMessage} (showing cached data)`)
      }
    } finally {
      setLoading(false)
    }
  }

  const handleForceUpdate = async () => {
    if (selectedServices.size === 0) {
      setError("Please select at least one service to update")
      return
    }

    try {
      setUpdating(true)
      setError(null)
      setUpdateResults([])

      const response = await fetch("/api/ecs-force-update", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          clusterName: selectedCluster,
          serviceNames: Array.from(selectedServices),
        }),
      })

      const results = await response.json()

      if (!response.ok) {
        throw new Error(results.error || "Failed to update services")
      }

      setUpdateResults(results)

      // Refresh data after update
      await fetchECSStatus()

      // Clear selections
      setSelectedServices(new Set())
    } catch (err) {
      setError(err instanceof Error ? err.message : "An error occurred during update")
    } finally {
      setUpdating(false)
    }
  }

  useEffect(() => {
    checkAWSHealth()
    fetchECSStatus()
  }, [])

  // Clear selection when cluster changes manually (not via metric click)
  useEffect(() => {
    setSelectedServices(new Set())
  }, [selectedCluster])

  const getStatusColor = (status: string) => {
    switch (status.toLowerCase()) {
      case "active":
      case "running":
        return "bg-green-500"
      case "pending":
        return "bg-yellow-500"
      case "stopped":
      case "inactive":
      case "error":
        return "bg-red-500"
      default:
        return "bg-gray-500"
    }
  }

  const getStatusIcon = (status: string) => {
    switch (status.toLowerCase()) {
      case "active":
      case "running":
        return <CheckCircle className="w-4 h-4" />
      case "pending":
        return <Clock className="w-4 h-4" />
      case "stopped":
      case "inactive":
      case "error":
        return <AlertCircle className="w-4 h-4" />
      default:
        return <Activity className="w-4 h-4" />
    }
  }

  const selectedClusterData = clusters.find((c) => c.clusterName === selectedCluster)

  const handleServiceSelection = (serviceName: string, checked: boolean) => {
    const newSelected = new Set(selectedServices)
    if (checked) {
      newSelected.add(serviceName)
    } else {
      newSelected.delete(serviceName)
    }
    setSelectedServices(newSelected)
  }

  const handleSelectAll = (checked: boolean) => {
    if (checked && selectedClusterData) {
      const filteredServices = getFilteredServices()
      setSelectedServices(new Set(filteredServices.map((s) => s.serviceName)))
    } else {
      setSelectedServices(new Set())
    }
  }

  const handleMetricClick = (clusterName: string, filterType: string) => {
    // If clicking the same cluster, just update filter without triggering useEffect
    if (selectedCluster === clusterName) {
      setStatusFilter(filterType)
    } else {
      setSelectedCluster(clusterName)
      setStatusFilter(filterType)
    }
    setSelectedServices(new Set()) // Clear selected services when filtering
  }

  const getFilteredServices = () => {
    if (!selectedClusterData) return []

    let services = selectedClusterData.services

    if (statusFilter === 'running') {
      services = services.filter(service => service.runningCount > 0)
    } else if (statusFilter === 'pending') {
      services = services.filter(service => service.pendingCount > 0)
    } else if (statusFilter === 'services') {
      // Show all services (no additional filtering)
      services = selectedClusterData.services
    }

    return services
  }

  const clearFilter = () => {
    setStatusFilter(null)
  }

  const openScaleDialog = (service: ServiceStatus) => {
    setScaleTarget(service)
    setDesiredCountInput(String(service.desiredCount))
    setScaleError(null)
  }

  const fetchTaskLogs = async (service: ServiceStatus, filterPattern: string) => {
    try {
      setLoadingLogs(true)
      setLogsError(null)

      const response = await fetch("/api/ecs-logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clusterName: selectedCluster,
          serviceName: service.serviceName,
          filterPattern,
        }),
      })

      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || "Failed to fetch CloudWatch logs")
      }

      setLogsData({ logGroupName: data.logGroupName, tasks: data.tasks })
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : "Failed to fetch CloudWatch logs")
    } finally {
      setLoadingLogs(false)
    }
  }

  const openLogsDialog = (service: ServiceStatus) => {
    setLogsTarget(service)
    setLogsFilter(CLUSTER_LOG_FILTER)
    setLogsData(null)
    setLogsError(null)
    void fetchTaskLogs(service, CLUSTER_LOG_FILTER)
  }

  const parsedDesiredCount = Number(desiredCountInput)
  const isDesiredCountValid =
    desiredCountInput.trim() !== "" &&
    Number.isInteger(parsedDesiredCount) &&
    parsedDesiredCount >= 0 &&
    parsedDesiredCount <= MAX_DESIRED_COUNT

  const handleScaleStep = (delta: number) => {
    const base = isDesiredCountValid ? parsedDesiredCount : (scaleTarget?.desiredCount ?? 0)
    const next = Math.min(MAX_DESIRED_COUNT, Math.max(0, base + delta))
    setDesiredCountInput(String(next))
    setScaleError(null)
  }

  const handleScaleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!scaleTarget) return

    if (!isDesiredCountValid) {
      setScaleError(`Enter a whole number between 0 and ${MAX_DESIRED_COUNT}`)
      return
    }

    if (parsedDesiredCount === scaleTarget.desiredCount) return

    try {
      setScaling(true)
      setScaleError(null)
      setError(null)

      const response = await fetch("/api/ecs-scale", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          clusterName: selectedCluster,
          serviceName: scaleTarget.serviceName,
          desiredCount: parsedDesiredCount,
        }),
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data.error || "Failed to update desired task count")
      }

      const updatedClusters = clusters.map((cluster) => {
        if (cluster.clusterName !== selectedCluster) return cluster
        const services = cluster.services.map((svc) =>
          svc.serviceName === scaleTarget.serviceName
            ? {
                ...svc,
                desiredCount: data.desiredCount,
                runningCount: data.runningCount,
                pendingCount: data.pendingCount,
              }
            : svc
        )
        return {
          ...cluster,
          services,
          runningTasksCount: services.reduce((sum, s) => sum + s.runningCount, 0),
          pendingTasksCount: services.reduce((sum, s) => sum + s.pendingCount, 0),
        }
      })

      setClusters(updatedClusters)
      DataCache.set("ecs-status", updatedClusters, 5 * 60 * 1000)

      setUpdateResults([
        {
          serviceName: scaleTarget.serviceName,
          success: true,
          message: `Desired count updated from ${scaleTarget.desiredCount} to ${data.desiredCount}`,
        },
      ])
      setScaleTarget(null)
    } catch (err) {
      setScaleError(err instanceof Error ? err.message : "Failed to update desired task count")
    } finally {
      setScaling(false)
    }
  }

  const handleConnectShell = async (serviceName: string, clusterName: string) => {
    try {
      const region = 'ap-southeast-3' // Based on the region mentioned in the UI

      // Create a comprehensive batch file with error handling
      const batchCommands = [
        '@echo off',
        'title ECS Shell Connection - ' + serviceName,
        'color 0A',
        'echo ====================================================',
        'echo           AWS ECS Shell Connection Tool',
        'echo ====================================================',
        'echo.',
        'echo Service: ' + serviceName,
        'echo Cluster: ' + clusterName,
        'echo Region: ' + region,
        'echo.',
        'echo Checking AWS CLI installation...',
        'aws --version >nul 2>&1',
        'if errorlevel 1 (',
        '    echo ERROR: AWS CLI is not installed or not in PATH',
        '    echo Please install AWS CLI v2 and try again',
        '    pause',
        '    exit /b 1',
        ')',
        'echo AWS CLI found!',
        'echo.',
        'echo Checking AWS credentials...',
        'aws sts get-caller-identity >nul 2>&1',
        'if errorlevel 1 (',
        '    echo ERROR: AWS credentials not configured',
        '    echo Please run "aws configure" first',
        '    pause',
        '    exit /b 1',
        ')',
        'echo AWS credentials OK!',
        'echo.',
        'echo Fetching running tasks for service ' + serviceName + '...',
        `aws ecs list-tasks --cluster ${clusterName} --service-name ${serviceName} --region ${region} --desired-status RUNNING --query "taskArns[0]" --output text > temp_task.txt 2>nul`,
        'if errorlevel 1 (',
        '    echo ERROR: Failed to fetch tasks',
        '    echo Make sure the service exists and you have proper permissions',
        '    pause',
        '    exit /b 1',
        ')',
        'set /p TASK_ARN=<temp_task.txt',
        'if "%TASK_ARN%"=="None" (',
        '    echo ERROR: No running tasks found for this service',
        '    echo The service may be stopped or still starting',
        '    del temp_task.txt 2>nul',
        '    pause',
        '    exit /b 1',
        ')',
        'echo Task ARN: %TASK_ARN%',
        'echo.',
        'echo Getting container information...',
        `aws ecs describe-tasks --cluster ${clusterName} --region ${region} --tasks %TASK_ARN% --query "tasks[0].containers[0].name" --output text > temp_container.txt 2>nul`,
        'if errorlevel 1 (',
        '    echo ERROR: Failed to get container details',
        '    del temp_task.txt 2>nul',
        '    pause',
        '    exit /b 1',
        ')',
        'set /p CONTAINER_NAME=<temp_container.txt',
        'echo Container: %CONTAINER_NAME%',
        'echo.',
        'echo Checking if ECS Exec is enabled...',
        `aws ecs describe-tasks --cluster ${clusterName} --region ${region} --tasks %TASK_ARN% --query "tasks[0].enableExecuteCommand" --output text > temp_exec.txt 2>nul`,
        'set /p EXEC_ENABLED=<temp_exec.txt',
        'if "%EXEC_ENABLED%"=="false" (',
        '    echo WARNING: ECS Exec is not enabled for this task',
        '    echo The service needs to be created/updated with enableExecuteCommand=true',
        '    echo Connection may fail...',
        '    echo.',
        ')',
        'echo ====================================================',
        'echo Connecting to container...',
        'echo Press Ctrl+C to disconnect when done',
        'echo ====================================================',
        'echo.',
        `aws ecs execute-command --cluster ${clusterName} --task %TASK_ARN% --container %CONTAINER_NAME% --interactive --command "/bin/bash" --region ${region}`,
        'if errorlevel 1 (',
        '    echo.',
        '    echo Connection failed. Trying with /bin/sh instead...',
        `    aws ecs execute-command --cluster ${clusterName} --task %TASK_ARN% --container %CONTAINER_NAME% --interactive --command "/bin/sh" --region ${region}`,
        ')',
        'echo.',
        'echo Connection closed.',
        'echo Cleaning up temporary files...',
        'del temp_task.txt temp_container.txt temp_exec.txt 2>nul',
        'echo Done.',
        'pause'
      ].join('\r\n')

      // Create and download the batch file
      const blob = new Blob([batchCommands], { type: 'text/plain' })
      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `ecs-shell-${serviceName}-${Date.now()}.bat`
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      window.URL.revokeObjectURL(url)

      // Show instruction modal/alert
      const message = `📥 Shell connection script downloaded!

🔧 Prerequisites:
• AWS CLI v2 installed
• AWS credentials configured (aws configure)
• ECS Execute Command enabled for the service

📋 Instructions:
1. Run the downloaded .bat file
2. The script will automatically connect you to the container
3. Use Ctrl+C to disconnect when done

⚠️ Note: If connection fails, the service may need ECS Exec enabled.`

      alert(message)

    } catch (err) {
      console.error('Error creating shell connection:', err)
      alert('❌ Error creating shell connection script. Please try again.')
    }
  }

  if (error && clusters.length === 0) {
    return (
      <div className="min-h-screen bg-gray-50 p-6">
        <div className="max-w-7xl mx-auto">
          <div className="text-center py-12">
            <AlertCircle className="w-12 h-12 text-red-500 mx-auto mb-4" />
            <h2 className="text-2xl font-bold text-gray-900 mb-2">Error Loading ECS Status</h2>
            <p className="text-gray-600 mb-4">{error}</p>
            <div className="space-y-2">
              <Button onClick={() => fetchECSStatus(true)}>
                <RefreshCw className="w-4 h-4 mr-2" />
                Try Again
              </Button>
              <Button variant="outline" onClick={checkAWSHealth}>
                <Wifi className="w-4 h-4 mr-2" />
                Check AWS Connection
              </Button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header with AWS Health Status */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold text-gray-900 mb-2">ECS Cluster Management</h1>
            <div className="flex items-center gap-4">
              <p className="text-gray-600">Monitor and manage your Amazon ECS clusters and services</p>
              <a
                href="/secrets-manager"
                className="text-sm text-blue-600 hover:text-blue-800 hover:underline flex items-center gap-1"
              >
                🔐 Secrets Manager
              </a>
              <a
                href="/metrics"
                className="text-sm text-blue-600 hover:text-blue-800 hover:underline flex items-center gap-1"
              >
                📊 Metrics Dashboard
              </a>
              {awsHealth && (
                <Badge
                  variant={awsHealth.status === "healthy" ? "default" : "destructive"}
                  className="flex items-center gap-1"
                >
                  {awsHealth.status === "healthy" ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                  AWS {awsHealth.status} ({awsHealth.region})
                </Badge>
              )}
            </div>
          </div>
          <div className="flex items-center gap-4">
            {lastUpdated && <p className="text-sm text-gray-500">Last updated: {lastUpdated.toLocaleTimeString()}</p>}
            <Button onClick={checkAWSHealth} variant="outline" size="sm">
              <Wifi className="w-4 h-4 mr-2" />
              Check AWS
            </Button>
            <Button onClick={() => fetchECSStatus(true)} disabled={loading}>
              <RefreshCw className={`w-4 h-4 mr-2 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        </div>

        {/* AWS Health Alert */}
        {awsHealth && awsHealth.status !== "healthy" && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              <strong>AWS Connection Issue:</strong> {awsHealth.message}
              <br />
              <small>
                Region: {awsHealth.region} | Last checked: {new Date(awsHealth.timestamp).toLocaleString()}
              </small>
            </AlertDescription>
          </Alert>
        )}

        {/* Cluster Overview Cards */}
        {loading ? (
          <div className="grid gap-4 md:grid-cols-3">
            {clusterNames.map((name) => (
              <Card key={name}>
                <CardHeader>
                  <Skeleton className="h-6 w-3/4" />
                  <Skeleton className="h-4 w-1/2" />
                </CardHeader>
                <CardContent>
                  <Skeleton className="h-16 w-full" />
                </CardContent>
              </Card>
            ))}
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-3">
            {clusters.map((cluster) => (
              <Card
                key={cluster.clusterName}
                className={`cursor-pointer transition-all ${selectedCluster === cluster.clusterName ? "ring-2 ring-blue-500" : ""} ${cluster.error ? "border-red-200 bg-red-50" : ""}`}
                onClick={() => setSelectedCluster(cluster.clusterName)}
              >
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <Server className="w-5 h-5" />
                    <CardTitle className="text-lg">{cluster.clusterName}</CardTitle>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${getStatusColor(cluster.status)}`} />
                    <CardDescription className="capitalize">{cluster.status}</CardDescription>
                  </div>
                  {cluster.error && <div className="text-xs text-red-600 mt-1">Error: {cluster.error}</div>}
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-3 gap-4">
                    <div
                      className="text-center cursor-pointer hover:bg-blue-50 rounded p-2 transition-colors"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleMetricClick(cluster.clusterName, 'services')
                      }}
                    >
                      <div className="text-xl font-bold text-blue-600">{cluster.activeServicesCount}</div>
                      <div className="text-xs text-gray-600">Services</div>
                    </div>
                    <div
                      className="text-center cursor-pointer hover:bg-green-50 rounded p-2 transition-colors"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleMetricClick(cluster.clusterName, 'running')
                      }}
                    >
                      <div className="text-xl font-bold text-green-600">{cluster.runningTasksCount}</div>
                      <div className="text-xs text-gray-600">Running</div>
                    </div>
                    <div
                      className="text-center cursor-pointer hover:bg-yellow-50 rounded p-2 transition-colors"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleMetricClick(cluster.clusterName, 'pending')
                      }}
                    >
                      <div className="text-xl font-bold text-yellow-600">{cluster.pendingTasksCount}</div>
                      <div className="text-xs text-gray-600">Pending</div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {/* Cluster Selection and Service Management */}
        {!loading && clusters.length > 0 && (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle className="flex items-center gap-2">
                    Service Management
                    {statusFilter && (
                      <Badge variant="secondary" className="capitalize">
                        Filtered by: {statusFilter}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-4 w-4 p-0 ml-1 hover:bg-transparent"
                          onClick={clearFilter}
                        >
                          ×
                        </Button>
                      </Badge>
                    )}
                  </CardTitle>
                  <CardDescription>
                    Select and manage services in your ECS cluster (Region: ap-southeast-3)
                    {statusFilter && (
                      <span className="block text-blue-600 mt-1">
                        Showing services with {statusFilter === 'running' ? 'running tasks' : statusFilter === 'pending' ? 'pending tasks' : 'active status'}
                      </span>
                    )}
                    <span className="block text-sm text-gray-500 mt-1">
                      💡 Click the chart icon button to fetch CPU/RAM metrics from CloudWatch • Use Shell button to download connection scripts
                    </span>
                  </CardDescription>
                </div>
                <div className="flex items-center gap-4">
                  <Select value={selectedCluster} onValueChange={(value) => {
                    setSelectedCluster(value)
                    setStatusFilter(null) // Clear filter when manually changing cluster
                  }}>
                    <SelectTrigger className="w-64">
                      <SelectValue placeholder="Select a cluster" />
                    </SelectTrigger>
                    <SelectContent>
                      {clusters.map((cluster) => (
                        <SelectItem key={cluster.clusterName} value={cluster.clusterName}>
                          {cluster.clusterName}
                          {cluster.error && <span className="text-red-500 ml-2">(Error)</span>}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    onClick={() => selectedClusterData && fetchAllServiceMetrics(selectedCluster, getFilteredServices())}
                    disabled={!selectedClusterData || getFilteredServices().filter(s => s.runningCount > 0).length === 0 || loadingMetrics.size > 0}
                    variant="outline"
                  >
                    {loadingMetrics.size > 0 ? (
                      <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    ) : (
                      <BarChart3 className="w-4 h-4 mr-2" />
                    )}
                    Load All Metrics
                  </Button>
                  <Button
                    onClick={handleForceUpdate}
                    disabled={selectedServices.size === 0 || updating}
                    variant="destructive"
                  >
                    {updating ? (
                      <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    ) : (
                      <RotateCcw className="w-4 h-4 mr-2" />
                    )}
                    Force Update ({selectedServices.size})
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {error && (
                <Alert className="mb-4" variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              {updateResults.length > 0 && (
                <Alert className="mb-4">
                  <CheckCircle className="h-4 w-4" />
                  <AlertDescription>
                    <div className="space-y-1">
                      <p className="font-medium">Update Results:</p>
                      {updateResults.map((result, index) => (
                        <p key={index} className={result.success ? "text-green-600" : "text-red-600"}>
                          {result.serviceName}: {result.message}
                        </p>
                      ))}
                    </div>
                  </AlertDescription>
                </Alert>
              )}

              {selectedClusterData && (
                <div className="space-y-4">
                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id="select-all"
                      checked={
                        getFilteredServices().length > 0 &&
                        selectedServices.size === getFilteredServices().length
                      }
                      onCheckedChange={handleSelectAll}
                      disabled={getFilteredServices().length === 0}
                    />
                    <label htmlFor="select-all" className="text-sm font-medium">
                      Select All Services ({getFilteredServices().length}
                      {statusFilter && ` filtered from ${selectedClusterData.services.length} total`})
                    </label>
                  </div>

                  <div className="border rounded-lg">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-12">Select</TableHead>
                          <TableHead>Service Name</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Tasks</TableHead>
                          <TableHead>CPU</TableHead>
                          <TableHead>RAM</TableHead>
                          <TableHead>Task Definition</TableHead>
                          <TableHead>Last Deployment</TableHead>
                          <TableHead>Created</TableHead>
                          <TableHead className="w-44">Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {selectedClusterData.error ? (
                          <TableRow>
                            <TableCell colSpan={10} className="text-center py-8">
                              <div className="text-red-600">
                                <AlertCircle className="w-8 h-8 mx-auto mb-2" />
                                <p className="font-medium">Error loading services</p>
                                <p className="text-sm">{selectedClusterData.error}</p>
                              </div>
                            </TableCell>
                          </TableRow>
                        ) : getFilteredServices().length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={10} className="text-center py-8 text-gray-500">
                              {statusFilter
                                ? `No services found with ${statusFilter === 'running' ? 'running tasks' : statusFilter === 'pending' ? 'pending tasks' : 'active status'}`
                                : "No services found in this cluster"
                              }
                              {statusFilter && (
                                <div className="mt-2">
                                  <Button variant="outline" size="sm" onClick={clearFilter}>
                                    Clear Filter
                                  </Button>
                                </div>
                              )}
                            </TableCell>
                          </TableRow>
                        ) : (
                          getFilteredServices().map((service) => (
                            <TableRow key={service.serviceName}>
                              <TableCell>
                                <Checkbox
                                  checked={selectedServices.has(service.serviceName)}
                                  onCheckedChange={(checked) =>
                                    handleServiceSelection(service.serviceName, checked as boolean)
                                  }
                                />
                              </TableCell>
                              <TableCell className="font-medium">{service.serviceName}</TableCell>
                              <TableCell>
                                <Badge variant="outline" className="flex items-center gap-1 w-fit">
                                  {getStatusIcon(service.status)}
                                  <span className="capitalize">{service.status}</span>
                                </Badge>
                              </TableCell>
                              <TableCell>
                                <div className="text-sm">
                                  <div>
                                    Running: {service.runningCount}/{service.desiredCount}
                                  </div>
                                  {service.pendingCount > 0 && (
                                    <div className="text-yellow-600">Pending: {service.pendingCount}</div>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell>
                                {(() => {
                                  const serviceKey = `${selectedCluster}:${service.serviceName}`
                                  const metrics = metricsData.get(serviceKey)
                                  const isLoading = loadingMetrics.has(serviceKey)

                                  // Format CPU spec (convert to vCPU if it's a number)
                                  const formatCpuSpec = (spec: string | null | undefined) => {
                                    if (!spec) return null
                                    const cpuNum = parseInt(spec)
                                    if (cpuNum >= 1024) {
                                      return `${(cpuNum / 1024).toFixed(2)} vCPU`
                                    }
                                    return `${spec} units`
                                  }

                                  const cpuSpecFormatted = formatCpuSpec(service.cpuSpec)

                                  if (service.runningCount === 0) {
                                    return (
                                      <div className="text-sm">
                                        <span className="text-gray-400">N/A</span>
                                        {cpuSpecFormatted && (
                                          <div className="text-xs text-gray-400 mt-0.5">
                                            Spec: {cpuSpecFormatted}
                                          </div>
                                        )}
                                      </div>
                                    )
                                  }

                                  if (isLoading) {
                                    return (
                                      <div className="text-sm">
                                        <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
                                        {cpuSpecFormatted && (
                                          <div className="text-xs text-gray-500 mt-0.5">
                                            {cpuSpecFormatted}
                                          </div>
                                        )}
                                      </div>
                                    )
                                  }

                                  if (metrics?.cpu.value) {
                                    return (
                                      <div className="text-sm">
                                        <span className={`font-medium ${parseFloat(metrics.cpu.value) > 80 ? 'text-red-600' : parseFloat(metrics.cpu.value) > 60 ? 'text-yellow-600' : 'text-green-600'}`}>
                                          {metrics.cpu.value}%
                                        </span>
                                        {cpuSpecFormatted && (
                                          <div className="text-xs text-gray-500 mt-0.5">
                                            {cpuSpecFormatted}
                                          </div>
                                        )}
                                      </div>
                                    )
                                  }

                                  return (
                                    <div className="text-sm">
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => fetchServiceMetrics(service.serviceName, selectedCluster)}
                                        className="h-6 px-2 text-xs"
                                      >
                                        <BarChart3 className="w-3 h-3 mr-1" />
                                        Load
                                      </Button>
                                      {cpuSpecFormatted && (
                                        <div className="text-xs text-gray-500 mt-0.5">
                                          {cpuSpecFormatted}
                                        </div>
                                      )}
                                    </div>
                                  )
                                })()}
                              </TableCell>
                              <TableCell>
                                {(() => {
                                  const serviceKey = `${selectedCluster}:${service.serviceName}`
                                  const metrics = metricsData.get(serviceKey)
                                  const isLoading = loadingMetrics.has(serviceKey)

                                  // Format Memory spec
                                  const formatMemorySpec = (spec: string | null | undefined) => {
                                    if (!spec) return null
                                    const memNum = parseInt(spec)
                                    if (memNum >= 1024) {
                                      return `${(memNum / 1024).toFixed(2)} GB`
                                    }
                                    return `${spec} MB`
                                  }

                                  const memorySpecFormatted = formatMemorySpec(service.memorySpec)

                                  if (service.runningCount === 0) {
                                    return (
                                      <div className="text-sm">
                                        <span className="text-gray-400">N/A</span>
                                        {memorySpecFormatted && (
                                          <div className="text-xs text-gray-400 mt-0.5">
                                            Spec: {memorySpecFormatted}
                                          </div>
                                        )}
                                      </div>
                                    )
                                  }

                                  if (isLoading) {
                                    return (
                                      <div className="text-sm">
                                        <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
                                        {memorySpecFormatted && (
                                          <div className="text-xs text-gray-500 mt-0.5">
                                            {memorySpecFormatted}
                                          </div>
                                        )}
                                      </div>
                                    )
                                  }

                                  if (metrics?.memory.value) {
                                    return (
                                      <div className="text-sm">
                                        <span className={`font-medium ${parseFloat(metrics.memory.value) > 80 ? 'text-red-600' : parseFloat(metrics.memory.value) > 60 ? 'text-yellow-600' : 'text-green-600'}`}>
                                          {metrics.memory.value}%
                                        </span>
                                        {memorySpecFormatted && (
                                          <div className="text-xs text-gray-500 mt-0.5">
                                            {memorySpecFormatted}
                                          </div>
                                        )}
                                      </div>
                                    )
                                  }

                                  return (
                                    <div className="text-sm">
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => fetchServiceMetrics(service.serviceName, selectedCluster)}
                                        className="h-6 px-2 text-xs"
                                      >
                                        <BarChart3 className="w-3 h-3 mr-1" />
                                        Load
                                      </Button>
                                      {memorySpecFormatted && (
                                        <div className="text-xs text-gray-500 mt-0.5">
                                          {memorySpecFormatted}
                                        </div>
                                      )}
                                    </div>
                                  )
                                })()}
                              </TableCell>
                              <TableCell className="font-mono text-sm">{service.taskDefinition}</TableCell>
                              <TableCell>
                                {service.lastDeployment ? (
                                  <div className="text-sm">
                                    <div className="capitalize">{service.lastDeployment.status}</div>
                                    <div className="text-gray-500">
                                      {new Date(service.lastDeployment.createdAt).toLocaleDateString()}
                                    </div>
                                  </div>
                                ) : (
                                  <span className="text-gray-400">N/A</span>
                                )}
                              </TableCell>
                              <TableCell className="text-sm text-gray-500">
                                {service.createdAt ? new Date(service.createdAt).toLocaleDateString() : "N/A"}
                              </TableCell>
                              <TableCell>
                                <div className="flex items-center gap-1">
                                  {(() => {
                                    const serviceKey = `${selectedCluster}:${service.serviceName}`
                                    const metrics = metricsData.get(serviceKey)
                                    const isLoading = loadingMetrics.has(serviceKey)

                                    return (
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => fetchServiceMetrics(service.serviceName, selectedCluster)}
                                        disabled={service.runningCount === 0 || isLoading}
                                        className="flex items-center gap-1 hover:bg-blue-50 hover:border-blue-300"
                                        title={
                                          service.runningCount === 0
                                            ? "No running tasks available"
                                            : metrics
                                              ? `CPU: ${metrics.cpu.value || 'N/A'}% | RAM: ${metrics.memory.value || 'N/A'}%`
                                              : "Fetch CPU and RAM metrics from CloudWatch"
                                        }
                                      >
                                        {isLoading ? (
                                          <Loader2 className="w-3 h-3 animate-spin" />
                                        ) : metrics ? (
                                          <CheckCircle className="w-3 h-3 text-green-600" />
                                        ) : (
                                          <BarChart3 className="w-3 h-3" />
                                        )}
                                      </Button>
                                    )
                                  })()}
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => openScaleDialog(service)}
                                    className="flex items-center gap-1 hover:bg-purple-50 hover:border-purple-300"
                                    title={`Scale desired task count for ${service.serviceName} (currently ${service.desiredCount})`}
                                    aria-label={`Scale tasks for ${service.serviceName}`}
                                  >
                                    <SlidersHorizontal className="w-3 h-3" />
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => openLogsDialog(service)}
                                    disabled={service.runningCount === 0}
                                    className="flex items-center gap-1 hover:bg-amber-50 hover:border-amber-300"
                                    title={
                                      service.runningCount === 0
                                        ? "No running tasks available for logs"
                                        : `View per-task CloudWatch startup logs for ${service.serviceName}`
                                    }
                                    aria-label={`View startup logs for ${service.serviceName}`}
                                  >
                                    <ScrollText className="w-3 h-3" />
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => handleConnectShell(service.serviceName, selectedCluster)}
                                    disabled={service.runningCount === 0}
                                    className="flex items-center gap-1 hover:bg-green-50 hover:border-green-300"
                                    title={
                                      service.runningCount === 0
                                        ? "❌ No running tasks available for shell connection"
                                        : `🔗 Download shell connection script for ${service.serviceName}\n\n• Downloads a .bat file to connect via AWS CLI\n• Requires AWS CLI v2 and proper credentials\n• ECS Exec must be enabled for the service`
                                    }
                                  >
                                    <Terminal className="w-3 h-3" />
                                  </Button>
                                </div>
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        <Dialog
          open={scaleTarget !== null}
          onOpenChange={(open) => {
            if (!open && !scaling) {
              setScaleTarget(null)
              setScaleError(null)
            }
          }}
        >
          <DialogContent className="sm:max-w-md">
            <form onSubmit={handleScaleSubmit}>
              <DialogHeader>
                <DialogTitle>Scale Tasks</DialogTitle>
                <DialogDescription>
                  Update desired task count for{" "}
                  <span className="font-mono font-medium text-foreground">
                    {scaleTarget?.serviceName}
                  </span>{" "}
                  in{" "}
                  <span className="font-mono">{selectedCluster}</span>.
                </DialogDescription>
              </DialogHeader>

              {scaleTarget && (
                <div className="space-y-4 py-4">
                  <div className="grid grid-cols-3 gap-2 rounded-md border bg-gray-50 p-3 text-center text-sm">
                    <div>
                      <div className="font-semibold text-green-600">{scaleTarget.runningCount}</div>
                      <div className="text-xs text-gray-500">Running</div>
                    </div>
                    <div>
                      <div className="font-semibold text-blue-600">{scaleTarget.desiredCount}</div>
                      <div className="text-xs text-gray-500">Desired</div>
                    </div>
                    <div>
                      <div className="font-semibold text-yellow-600">{scaleTarget.pendingCount}</div>
                      <div className="text-xs text-gray-500">Pending</div>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="desired-count">New Desired Task Count</Label>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        onClick={() => handleScaleStep(-1)}
                        disabled={scaling || (isDesiredCountValid && parsedDesiredCount <= 0)}
                        aria-label="Decrease desired count"
                      >
                        <Minus className="h-4 w-4" />
                      </Button>
                      <Input
                        id="desired-count"
                        type="number"
                        min={0}
                        max={MAX_DESIRED_COUNT}
                        step={1}
                        value={desiredCountInput}
                        onChange={(e) => {
                          setDesiredCountInput(e.target.value)
                          setScaleError(null)
                        }}
                        disabled={scaling}
                        className="text-center font-mono"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        onClick={() => handleScaleStep(1)}
                        disabled={scaling || (isDesiredCountValid && parsedDesiredCount >= MAX_DESIRED_COUNT)}
                        aria-label="Increase desired count"
                      >
                        <Plus className="h-4 w-4" />
                      </Button>
                    </div>
                    <p className="text-xs text-gray-500">
                      Allowed range: 0–{MAX_DESIRED_COUNT} tasks.
                    </p>
                  </div>

                  {isDesiredCountValid && parsedDesiredCount !== scaleTarget.desiredCount && (
                    <Alert
                      variant={parsedDesiredCount === 0 ? "destructive" : "default"}
                      className="py-2"
                    >
                      <AlertDescription className="text-sm">
                        {parsedDesiredCount === 0
                          ? `This will stop all running tasks (${scaleTarget.desiredCount} → 0).`
                          : parsedDesiredCount > scaleTarget.desiredCount
                            ? `Adds ${parsedDesiredCount - scaleTarget.desiredCount} task${parsedDesiredCount - scaleTarget.desiredCount === 1 ? "" : "s"} (${scaleTarget.desiredCount} → ${parsedDesiredCount}).`
                            : `Removes ${scaleTarget.desiredCount - parsedDesiredCount} task${scaleTarget.desiredCount - parsedDesiredCount === 1 ? "" : "s"} (${scaleTarget.desiredCount} → ${parsedDesiredCount}).`}
                      </AlertDescription>
                    </Alert>
                  )}

                  {scaleError && (
                    <Alert variant="destructive" className="py-2">
                      <AlertCircle className="h-4 w-4" />
                      <AlertDescription className="text-sm">{scaleError}</AlertDescription>
                    </Alert>
                  )}
                </div>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setScaleTarget(null)
                    setScaleError(null)
                  }}
                  disabled={scaling}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={
                    scaling ||
                    !scaleTarget ||
                    !isDesiredCountValid ||
                    parsedDesiredCount === scaleTarget.desiredCount
                  }
                >
                  {scaling && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Update Tasks
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        <Dialog
          open={logsTarget !== null}
          onOpenChange={(open) => {
            if (!open) {
              setLogsTarget(null)
              setLogsError(null)
            }
          }}
        >
          <DialogContent className="sm:max-w-4xl max-h-[85vh] flex flex-col">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                Startup Logs — {logsTarget?.serviceName}
                {logsTarget && (
                  <Badge variant="outline">
                    Running {logsTarget.runningCount}/{logsTarget.desiredCount}
                  </Badge>
                )}
              </DialogTitle>
              <DialogDescription>
                {logsData?.logGroupName ? (
                  <span className="font-mono">{logsData.logGroupName}</span>
                ) : (
                  "CloudWatch Logs per running task"
                )}{" "}
                ({selectedCluster})
              </DialogDescription>
            </DialogHeader>

            {logsTarget && (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  void fetchTaskLogs(logsTarget, logsFilter)
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <Input
                  value={logsFilter}
                  onChange={(e) => setLogsFilter(e.target.value)}
                  placeholder="CloudWatch filter pattern (empty = first 300 startup lines)"
                  className="flex-1 min-w-[220px] font-mono text-xs"
                  aria-label="CloudWatch log filter pattern"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loadingLogs}
                  onClick={() => {
                    setLogsFilter(CLUSTER_LOG_FILTER)
                    void fetchTaskLogs(logsTarget, CLUSTER_LOG_FILTER)
                  }}
                >
                  JGroups/Infinispan
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loadingLogs}
                  onClick={() => {
                    setLogsFilter("")
                    void fetchTaskLogs(logsTarget, "")
                  }}
                >
                  All Startup
                </Button>
                <Button type="submit" size="sm" disabled={loadingLogs}>
                  {loadingLogs ? (
                    <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3 h-3 mr-1" />
                  )}
                  Fetch
                </Button>
              </form>
            )}

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              {logsError && (
                <Alert variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertDescription>{logsError}</AlertDescription>
                </Alert>
              )}

              {loadingLogs && (
                <div className="flex items-center justify-center py-8 text-sm text-gray-500">
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Loading per-task CloudWatch logs...
                </div>
              )}

              {!loadingLogs && logsData && logsData.tasks.length === 0 && (
                <div className="text-center py-8 text-sm text-gray-500">
                  No running tasks found for this service.
                </div>
              )}

              {!loadingLogs &&
                logsData?.tasks.map((task) => (
                  <div key={task.taskId} className="rounded-md border">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-gray-50 px-3 py-2 text-xs">
                      <div className="font-mono font-medium">
                        Task: {task.taskId}
                        {task.logStreamName && (
                          <span className="ml-2 text-gray-500 font-normal">{task.logStreamName}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-gray-600">
                        <Badge variant="outline" className="text-[10px]">
                          {task.lastStatus}
                        </Badge>
                        {task.startedAt && (
                          <span>Started: {new Date(task.startedAt).toLocaleString()}</span>
                        )}
                        <span>{task.events.length} lines</span>
                      </div>
                    </div>

                    {task.error ? (
                      <div className="p-3 text-xs text-red-600">{task.error}</div>
                    ) : task.events.length === 0 ? (
                      <div className="p-3 text-xs text-gray-500">
                        No matching log events found. Try clicking &quot;All Startup&quot; or check another filter.
                      </div>
                    ) : (
                      <pre className="max-h-60 overflow-auto bg-gray-950 p-3 text-[11px] leading-relaxed text-gray-100 font-mono">
                        {task.events.map((ev, idx) => (
                          <div
                            key={idx}
                            className={
                              CLUSTER_LOG_HIGHLIGHT.test(ev.message)
                                ? "bg-yellow-500/20 text-yellow-100 px-1 -mx-1"
                                : ""
                            }
                          >
                            {ev.timestamp && (
                              <span className="text-gray-400 mr-2">
                                {new Date(ev.timestamp).toLocaleTimeString()}
                              </span>
                            )}
                            {ev.message.trimEnd()}
                          </div>
                        ))}
                      </pre>
                    )}
                  </div>
                ))}
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}
