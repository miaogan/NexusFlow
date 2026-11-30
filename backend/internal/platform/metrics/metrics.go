package metrics

import (
	"net/http"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// QueueLength backs the K8s HPA custom metric described in the design doc.
var QueueLength = promauto.NewGaugeVec(prometheus.GaugeOpts{
	Name: "nexusflow_queue_length",
	Help: "Number of pending messages per topic.",
}, []string{"service", "topic"})

// ProcessingLatency tracks per-stage processing latency.
var ProcessingLatency = promauto.NewHistogramVec(prometheus.HistogramOpts{
	Name:    "nexusflow_processing_latency_seconds",
	Help:    "Processing latency by stage.",
	Buckets: prometheus.DefBuckets,
}, []string{"service", "stage"})

// GuardrailScans counts guardrail evaluations by direction and decision.
var GuardrailScans = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "nexusflow_guardrail_scans_total",
	Help: "Guardrail evaluations by direction and decision.",
}, []string{"direction", "result"})

// GuardrailBlocks counts enforced blocks by direction and category.
var GuardrailBlocks = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "nexusflow_guardrail_blocks_total",
	Help: "Guardrail blocks by direction and category.",
}, []string{"direction", "category"})

// GuardrailScanLatency tracks local rule evaluation latency.
var GuardrailScanLatency = promauto.NewHistogramVec(prometheus.HistogramOpts{
	Name:    "nexusflow_guardrail_scan_duration_seconds",
	Help:    "Guardrail scan latency by direction.",
	Buckets: []float64{0.001, 0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5},
}, []string{"direction"})

func Handler() http.Handler {
	return promhttp.Handler()
}
