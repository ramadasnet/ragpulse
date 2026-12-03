<script setup lang="ts">
withDefaults(defineProps<{title?: string; description?: string; pad?: boolean}>(), {pad: true})
</script>

<template>
    <section class="panel card">
        <header v-if="title || $slots.actions || $slots.header" class="card-head">
            <slot name="header">
                <div class="card-heading stack" style="--gap: 4px">
                    <h2 class="card-title">{{ title }}</h2>
                    <p v-if="description" class="muted small">{{ description }}</p>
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
    border-color: var(--section-border);
    overflow: hidden;
}
.card-head {
    display: flex;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 10px 16px;
    padding: 14px var(--card-inset);
    background: var(--section-heading-bg);
    border-bottom: 1px solid var(--border);
}
.card-heading {
    flex: 1 1 200px;
    min-width: 0;
}
.card-actions {
    margin-inline-start: auto;
}
.card-head :deep(.card-title) {
    font-size: 16px;
}
.card-body {
    padding: var(--card-inset);
}
.card-foot {
    padding: 12px var(--card-inset);
    border-top: 1px solid var(--border);
    background: var(--bg-elev);
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}
@media (min-width: 721px) {
    .card {
        --card-inset: 20px;
    }
}
</style>
