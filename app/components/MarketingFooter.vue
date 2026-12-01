<script setup lang="ts">
import {repositoryUrl} from "#shared/marketing"
</script>

<template>
    <footer class="foot">
        <div class="foot-in">
            <AppLogo />
            <a class="foot-github" :href="repositoryUrl" target="_blank" rel="noopener" aria-label="View RAGPulse on GitHub">
                <!-- Lucide no longer ships brand icons -->
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path
                        d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"
                    />
                    <path d="M9 18c-4.51 2-5-2-7-2" />
                </svg>
            </a>
        </div>
    </footer>
</template>

<style scoped>
.foot {
    margin-top: auto;
    border-top: 1px solid var(--border);
    background: var(--bg-elev);
}
.foot-in {
    max-width: 1080px;
    margin: 0 auto;
    padding: 44px 24px calc(44px + env(safe-area-inset-bottom, 0px));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 24px;
}
.foot-github {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 44px;
    min-height: 44px;
    color: var(--text-muted);
    transition: color 0.15s var(--ease);
}
.foot-github:hover {
    color: var(--text);
}
@media (max-width: 720px) {
    .foot-in {
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: 18px;
    }
}
</style>
