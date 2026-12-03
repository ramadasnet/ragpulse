<script setup lang="ts">
withDefaults(defineProps<{title?: string; description?: string; pad?: boolean}>(), {pad: true})
</script>

<template>
    <section class="panel card">
        <header v-if="title || $slots.actions || $slots.header" class="card-head">
            <slot name="header">
                <div class="card-heading">
                    <span v-if="$slots.icon" class="card-icon" aria-hidden="true"><slot name="icon" /></span>
                    <div class="stack" style="--gap: 4px">
                        <h2 class="card-title">{{ title }}</h2>
                        <p v-if="description" class="muted small">{{ description }}</p>
                    </div>
                </div>
            </slot>
            <div v-if="$slots.actions" class="card-actions row"><slot name="actions" /></div>
        </header>
        <div :class="{'card-body': pad}"><slot /></div>
        <footer v-if="$slots.footer" class="card-foot"><slot name="footer" /></footer>
    </section>
</template>

<style scoped>
.card {
    --card-inset: 16px;
    background: var(--section-body-bg);
    border-color: var(--section-border);
    border-radius: calc(var(--radius-lg) + 4px);
    box-shadow: var(--glass-shadow);
    overflow: hidden;
}
.card-head {
    --card-heading-bg: color-mix(in srgb, var(--section-heading-bg) 67%, var(--section-body-bg));
    display: flex;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 10px 16px;
    padding: 14px var(--card-inset);
    background: var(--card-heading-bg);
    border-bottom: 1px solid var(--section-divider);
    --text-dim: #bbc6d7;
    --text-muted: #c4cedb;
}
.card-heading {
    flex: 1 1 200px;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 12px;
}
.card-icon {
    flex: none;
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: var(--radius-sm);
    background: var(--accent-soft);
    color: var(--accent);
}
.card-actions {
    margin-inline-start: auto;
}
.card-head :deep(.card-title) {
    font-size: 17px;
}
.card-body {
    padding: calc(var(--card-inset) + 4px) var(--card-inset);
}
.card-foot {
    padding: 12px var(--card-inset);
    border-top: 1px solid var(--border);
    background: var(--bg-elev);
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}
/* Keep the card body translucent without filtering its full area on scroll. */
@media (prefers-reduced-transparency: no-preference) {
    .card {
        background: color-mix(in srgb, var(--section-body-bg) 72%, transparent);
    }
}
@supports (backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)) {
    @media (prefers-reduced-transparency: no-preference) {
        .card-head {
            background: linear-gradient(115deg, rgb(233 246 255 / 0.12), rgb(233 246 255 / 0.02) 75%), color-mix(in srgb, var(--card-heading-bg) 76%, transparent);
            border-bottom-color: color-mix(in srgb, var(--section-divider) 72%, transparent);
            box-shadow: var(--glass-sheen);
            -webkit-backdrop-filter: blur(6px) saturate(120%);
            backdrop-filter: blur(6px) saturate(120%);
        }
    }
}
@media (min-width: 721px) {
    .card {
        --card-inset: 24px;
    }
}
</style>
